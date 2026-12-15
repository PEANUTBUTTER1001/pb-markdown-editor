const { app, BrowserWindow, ipcMain, dialog, Menu, screen, shell } = require('electron');
const crypto = require('crypto');
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');

const APP_TITLE = 'PB Markdown Editor';
const UNTITLED = '제목 없음';

// 이 앱이 다루는 확장자. 렌더러가 임의 경로의 아무 파일이나 읽지 못하도록 제한한다.
const MARKDOWN_EXTENSIONS = ['.md', '.markdown'];

// 기본 브라우저·메일 앱으로 넘겨도 되는 링크. 그 외 스킴은 열지 않는다.
const EXTERNAL_PROTOCOLS = ['http:', 'https:', 'mailto:'];

let mainWindow = null;

// 렌더러가 알려주는 현재 문서 상태. 창 제목과 종료 확인에 사용한다.
const documentState = {
  filePath: null,
  isDirty: false
};

// 종료 확인을 이미 마쳤음을 표시. close 핸들러의 재진입을 막는다.
let isClosingConfirmed = false;

// 렌더러가 준비되기 전에 도착한 열기 요청을 보관한다. (IPC 레이스 방지)
let isRendererReady = false;
let pendingOpenPaths = [];

// 외부 파일 감시(fs.watch) 및 3초 디바운스 관리
const activeWatchers = new Map(); // filePath -> { watcher, timer }
const FILE_DEBOUNCE_MS = 3000; // 사용자 요구사항: 수정이 멈춘 뒤 3초 대기

function startWatchingFile(filePath) {
  if (!isMarkdownPath(filePath) || !fs.existsSync(filePath)) return;
  if (activeWatchers.has(filePath)) return;

  try {
    // 자체 저장으로 생긴 이벤트도 전달된다. 실제 변경 여부는 렌더러가 내용 버전으로 판단한다.
    const watcher = fs.watch(filePath, () => {
      const entry = activeWatchers.get(filePath);
      if (!entry) return;

      if (entry.timer) {
        clearTimeout(entry.timer);
      }

      entry.timer = setTimeout(() => {
        entry.timer = null;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('file:changed', filePath);
        }
      }, FILE_DEBOUNCE_MS);
    });

    watcher.on('error', (err) => {
      console.error('File watcher error:', filePath, err);
      stopWatchingFile(filePath);
    });

    activeWatchers.set(filePath, { watcher, timer: null });
  } catch (err) {
    console.error('Failed to start file watcher:', filePath, err);
  }
}

function stopWatchingFile(filePath) {
  const entry = activeWatchers.get(filePath);
  if (entry) {
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.watcher.close();
    } catch (_) {}
    activeWatchers.delete(filePath);
  }
}

function stopAllWatchers() {
  for (const filePath of Array.from(activeWatchers.keys())) {
    stopWatchingFile(filePath);
  }
}

function isMarkdownPath(filePath) {
  return (
    typeof filePath === 'string' &&
    MARKDOWN_EXTENSIONS.includes(path.extname(filePath).toLowerCase())
  );
}

/**
 * 실행 인자에서 열어야 할 마크다운 파일 경로를 찾는다.
 * Electron 옵션 플래그와 개발 모드의 '.' 인자를 제외하고, 실제 존재하는 파일만 채택한다.
 * @param {string[]} argv
 * @returns {string[]}
 */
function extractMarkdownPaths(argv) {
  return (argv || [])
    .slice(1) // argv[0] 은 실행 파일 경로
    .filter((arg) => typeof arg === 'string' && arg !== '.' && !arg.startsWith('-'))
    .map((arg) => path.resolve(arg))
    .filter((resolved) => isMarkdownPath(resolved) && fs.existsSync(resolved));
}

/** 파일 내용이 바뀌었는지 비교하기 위한 식별값 */
function getVersion(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * 파일을 읽는다. 편집기는 줄바꿈을 \n 으로만 다루므로 통일해서 돌려주고,
 * 저장할 때 되돌릴 수 있도록 원본 형식을 함께 알려준다.
 * @returns {{content: string, version: string, format: {eol: string, hasBom: boolean}}}
 */
function readMarkdownFile(filePath) {
  const buffer = fs.readFileSync(filePath);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch (err) {
    // 깨진 글자로 열면 저장할 때 원본이 손상되므로 열지 않는다.
    throw new Error('UTF-8 형식이 아닌 파일입니다. 원본 손상을 막기 위해 열지 않았습니다.\n다른 편집기에서 UTF-8로 저장한 뒤 다시 열어 주세요.');
  }

  const hasBom = text.startsWith('\ufeff');
  // 줄바꿈이 섞여 있으면 더 많이 쓰인 쪽을 따른다.
  const crlfCount = text.split('\r\n').length - 1;
  const lfCount = text.split('\n').length - 1 - crlfCount;
  return {
    content: (hasBom ? text.slice(1) : text).replace(/\r\n?/g, '\n'),
    version: getVersion(buffer),
    format: { eol: crlfCount > lfCount ? '\r\n' : '\n', hasBom }
  };
}

/**
 * 마지막으로 읽거나 저장한 뒤 다른 프로그램이 파일을 바꿨으면 덮어쓸지 확인한다.
 * @returns {Promise<boolean>} 저장해도 되면 true
 */
async function confirmOverwrite(filePath, expectedVersion, newData) {
  if (!expectedVersion || !fs.existsSync(filePath)) return true;
  const diskVersion = getVersion(fs.readFileSync(filePath));
  if (diskVersion === expectedVersion || diskVersion === getVersion(newData)) return true;

  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['덮어쓰기', '취소'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: '외부에서 수정된 파일',
    message: `[${path.basename(filePath)}] 파일이 다른 프로그램에서 수정되었습니다. 덮어쓰시겠습니까?`,
    detail: '덮어쓰면 다른 프로그램에서 수정한 내용이 사라집니다.\n두 내용을 모두 남기려면 취소한 뒤 다른 이름으로 저장하세요.'
  });
  return response === 0;
}

function updateWindowTitle() {
  if (!mainWindow) return;
  const fileName = documentState.filePath ? path.basename(documentState.filePath) : UNTITLED;
  mainWindow.setTitle(`${documentState.isDirty ? '*' : ''}${fileName} - ${APP_TITLE}`);
}

/** 렌더러가 준비된 뒤에 열기 요청을 보낸다. 준비 전이면 보관했다가 순서대로 전달한다. */
function openFileInRenderer(filePath) {
  if (!isRendererReady) {
    pendingOpenPaths.push(filePath);
    return;
  }
  mainWindow.webContents.send('open-file', filePath);
}

/**
 * 렌더러에 저장을 요청하고 결과를 기다린다.
 * 렌더러만 현재 편집 중인 내용을 알고 있으므로 왕복이 필요하다.
 * @param {string|null} tabId 저장할 탭. 없으면 수정된 탭을 모두 저장한다
 * @returns {Promise<{saved: boolean}>}
 */
function requestRendererSave(tabId) {
  return new Promise((resolve) => {
    ipcMain.once('save-result', (_event, result) => resolve(result || { saved: false }));
    mainWindow.webContents.send('request-save', tabId);
  });
}

/**
 * 미저장 변경이 있으면 3지선다로 확인한다.
 * @param {string|null} tabId 닫으려는 탭. 없으면 앱 종료로 보고 모든 탭을 대상으로 한다
 * @returns {Promise<boolean>} 진행해도 되면 true, 취소면 false
 */
async function confirmDiscardChanges(tabId = null) {
  if (!documentState.isDirty) return true;

  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['저장', '저장 안 함', '취소'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
    title: '저장하지 않은 변경 사항',
    message: '변경 사항을 저장하시겠습니까?',
    detail: '저장하지 않으면 변경 내용이 사라집니다.'
  });

  if (response === 2) return false; // 취소
  if (response === 1) return true;  // 저장 안 함

  const result = await requestRendererSave(tabId);
  return !!result.saved; // 저장 대화상자를 취소했다면 진행하지 않는다
}

function getWindowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

/**
 * 마지막 종료 시의 창 위치와 크기를 읽는다.
 * 모니터 구성이 바뀌어 창이 화면 밖에 놓이게 되면 위치는 버리고 크기만 사용한다.
 * @returns {{bounds: Object, isMaximized: boolean}}
 */
function loadWindowState() {
  const defaults = { bounds: { width: 1000, height: 700 }, isMaximized: false };
  try {
    const { x, y, width, height, isMaximized } = JSON.parse(
      fs.readFileSync(getWindowStatePath(), 'utf-8')
    );
    if (![x, y, width, height].every(Number.isInteger) || width <= 0 || height <= 0) {
      return defaults;
    }

    // 제목 표시줄을 잡아 옮길 수 있을 만큼 화면 안에 들어와 있는지 확인한다.
    const isReachable = screen.getAllDisplays().some(({ workArea }) =>
      x + width >= workArea.x + 100 &&
      x <= workArea.x + workArea.width - 100 &&
      y >= workArea.y - 10 &&
      y <= workArea.y + workArea.height - 50
    );
    return {
      bounds: isReachable ? { x, y, width, height } : { width, height },
      isMaximized: !!isMaximized
    };
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Failed to load window state:', err);
    return defaults;
  }
}

function saveWindowState() {
  if (!mainWindow) return;
  try {
    const state = { ...mainWindow.getNormalBounds(), isMaximized: mainWindow.isMaximized() };
    fs.writeFileSync(getWindowStatePath(), JSON.stringify(state), 'utf-8');
  } catch (err) {
    console.error('Failed to save window state:', err);
  }
}

/** 웹·메일 링크를 OS 기본 앱으로 연다. */
function openExternalLink(url) {
  if (!URL.canParse(url) || !EXTERNAL_PROTOCOLS.includes(new URL(url).protocol)) return;
  shell.openExternal(url).catch((err) => console.error('Failed to open external link:', url, err));
}

/**
 * Electron 기본 메뉴에서 새로고침만 뺀 메뉴를 설정한다.
 * 새로고침(Ctrl+R)은 편집 중인 내용을 확인 없이 지운다.
 */
function setupMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    { role: 'windowMenu' }
  ]));
}

/**
 * 문서에 포함된 네트워크 경로(//서버/..., file://서버/...) 요청을 차단한다.
 * Windows 는 이런 경로에 접속할 때 로그인 자격 증명의 해시를 서버로 보낼 수 있다.
 * 표기법이 다양해 서버 이름을 거르는 대신 드라이브 경로(file:///C:/...)만 허용한다.
 * 앱 자체가 네트워크 폴더에 설치된 경우를 위해 앱이 있는 서버는 예외로 둔다.
 */
function blockNetworkFileRequests(session) {
  const appHost = pathToFileURL(__dirname).hostname;
  session.webRequest.onBeforeRequest((details, callback) => {
    const { protocol, hostname, pathname } = new URL(details.url);
    const isAllowedFile =
      hostname === '' ? /^\/[a-z]:\//i.test(pathname) : hostname === appHost;
    callback({ cancel: protocol === 'file:' && !isAllowedFile });
  });
}

function createWindow () {
  const windowState = loadWindowState();

  mainWindow = new BrowserWindow({
    ...windowState.bounds,
    show: false, // 창을 처음에 숨김
    backgroundColor: '#f6f8fa', // 기본 배경색 지정으로 깜빡임 방지
    icon: path.join(__dirname, 'assets', 'icon.ico'), // 앱 아이콘 설정
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    },
    autoHideMenuBar: true
  });

  blockNetworkFileRequests(mainWindow.webContents.session);

  // 앱 화면은 다른 페이지로 이동하지 않는다. 이동하면 편집 중인 내용이 사라지고
  // 이동한 페이지에 preload API 가 노출된다.
  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
    openExternalLink(event.url);
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalLink(url);
    return { action: 'deny' };
  });

  // 상대 경로는 앱 경로 기준으로 해석되므로 __dirname 을 명시한다.
  mainWindow.loadFile(path.join(__dirname, 'popup.html'));

  // 화면이 완전히 렌더링된 후에 창을 띄움
  mainWindow.once('ready-to-show', () => {
    if (windowState.isMaximized) mainWindow.maximize();
    mainWindow.show();
    updateWindowTitle();
  });

  // Windows 종료·로그오프 시에는 close 이벤트가 오지 않는다.
  mainWindow.on('session-end', saveWindowState);

  // 미저장 변경이 있으면 종료 전에 확인한다.
  mainWindow.on('close', (event) => {
    saveWindowState();
    if (isClosingConfirmed || !documentState.isDirty) return;

    event.preventDefault();
    confirmDiscardChanges().then((canClose) => {
      if (!canClose) return;
      isClosingConfirmed = true;
      mainWindow.close();
    });
  });

  mainWindow.on('closed', () => {
    stopAllWatchers();
    mainWindow = null;
    isRendererReady = false;
  });
}

// 단일 인스턴스로만 동작한다. .md 파일을 여러 번 더블클릭해도 창이 늘어나지 않는다.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', async (_event, argv) => {
    // 탭 시스템 지원: 기존 문서를 닫지 않고 새 탭으로 바로 전달
    extractMarkdownPaths(argv).forEach(openFileInRenderer);

    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    // 파일 읽기. 모든 fs 접근은 메인 프로세스에서만 이루어진다.
    ipcMain.handle('file:read', async (_event, filePath) => {
      if (!isMarkdownPath(filePath)) {
        throw new Error('InvalidFileType');
      }
      const file = readMarkdownFile(filePath);
      // 읽은 파일은 자동으로 감시 시작
      startWatchingFile(filePath);
      return file;
    });

    // 파일 감시 시작/중지 핸들러
    ipcMain.handle('file:watch', async (_event, filePath) => {
      if (filePath && isMarkdownPath(filePath)) {
        startWatchingFile(filePath);
        return true;
      }
      return false;
    });

    ipcMain.handle('file:unwatch', async (_event, filePath) => {
      if (filePath) {
        stopWatchingFile(filePath);
        return true;
      }
      return false;
    });

    // 파일 저장. filePath 가 없으면 저장 대화상자를 띄운다.
    // expectedVersion 은 렌더러가 알고 있는 디스크 내용의 버전이다. 다르면 덮어쓸지 확인한다.
    ipcMain.handle('file:save', async (_event, { content, filePath, expectedVersion, format }) => {
      let targetPath = filePath;

      if (!targetPath) {
        const { canceled, filePath: chosenPath } = await dialog.showSaveDialog(mainWindow, {
          title: '마크다운 파일 저장',
          defaultPath: documentState.filePath || 'document.md',
          filters: [{ name: 'Markdown', extensions: ['md'] }]
        });
        if (canceled || !chosenPath) {
          return { saved: false };
        }
        targetPath = chosenPath;
      }

      if (!isMarkdownPath(targetPath)) {
        throw new Error('InvalidFileType');
      }

      const { eol, hasBom } = format || { eol: '\n', hasBom: false };
      const data = Buffer.from((hasBom ? '\ufeff' : '') + content.replace(/\n/g, eol), 'utf-8');

      if (filePath && !(await confirmOverwrite(targetPath, expectedVersion, data))) {
        return { saved: false };
      }

      fs.writeFileSync(targetPath, data);
      startWatchingFile(targetPath);
      return { saved: true, filePath: targetPath, version: getVersion(data) };
    });

    // 렌더러가 알려주는 문서 상태를 창 제목에 반영한다.
    ipcMain.on('window:set-state', (_event, state) => {
      documentState.filePath = (state && state.filePath) || null;
      documentState.isDirty = !!(state && state.isDirty);
      updateWindowTitle();
    });

    // 렌더러 준비 완료. 보관해 둔 열기 요청이 있으면 지금 전달한다.
    ipcMain.on('renderer:ready', () => {
      isRendererReady = true;
      const filePaths = pendingOpenPaths;
      pendingOpenPaths = [];
      filePaths.forEach(openFileInRenderer);
    });

    // 수정된 탭을 닫기 전 확인
    ipcMain.handle('dialog:confirm-discard', async (_event, tabId) => confirmDiscardChanges(tabId));

    // 렌더러의 오류 안내를 네이티브 대화상자로 표시한다.
    ipcMain.handle('dialog:message', async (_event, options) => {
      const { type, message, detail } = options || {};
      await dialog.showMessageBox(mainWindow, {
        type: type || 'info',
        buttons: ['확인'],
        noLink: true,
        title: APP_TITLE,
        message: message || '',
        detail: detail || ''
      });
    });

    setupMenu();
    createWindow();

    // 연결 프로그램으로 실행된 경우. 렌더러 준비 전이면 큐에 보관된다.
    // 먼저 실행된 요청이 앞에 오도록, 그사이 도착한 다른 실행의 요청보다 앞에 둔다.
    pendingOpenPaths.unshift(...extractMarkdownPaths(process.argv));

    app.on('activate', function () {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});
