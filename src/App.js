const MarkdownService = require('./services/MarkdownService');
const FileService = require('./services/FileService');
const SessionService = require('./services/SessionService');
const ScrollManager = require('./ui/ScrollManager');
const SplitterManager = require('./ui/SplitterManager');
const LayoutManager = require('./ui/LayoutManager');
const ThemeManager = require('./ui/ThemeManager');
const EditorMetricsManager = require('./ui/EditorMetricsManager');
const TabManager = require('./ui/TabManager');

// 기본 브라우저·메일 앱으로 여는 링크. 메인 프로세스가 화면 이동을 막고 대신 연다.
const EXTERNAL_LINK = /^(?:https?|mailto):/i;

/** IPC 오류에 붙는 내부 문구를 떼고 사용자에게 보여 줄 내용만 남긴다. */
function getErrorDetail(err) {
  return String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

// 입력이 이 시간만큼 멈추면 미리보기를 갱신한다.
const PREVIEW_DELAY_MS = 150;

class App {
  constructor() {
    // Services
    this.markdownService = new MarkdownService();
    this.fileService = new FileService();
    this.sessionService = new SessionService();

    // Document state
    this.currentFilePath = null;
    this.isDirty = false;
    this._statusTimer = null;
    this._previewTimer = null;
    this._pendingSave = null; // 진행 중인 저장. 덮어쓰기 확인 창이 열려 있는 동안도 포함한다

    // DOM Elements
    this.inputArea = document.getElementById('markdown-input');
    this.outputArea = document.getElementById('markdown-output');
    this.container = document.getElementById('main-container');
    this.editorPane = document.getElementById('editor-pane');
    this.previewPane = document.getElementById('preview-pane');
    this.splitter = document.getElementById('splitter');
    this.btnToggle = document.getElementById('btn-toggle-layout');
    this.btnSave = document.getElementById('btn-save');
    this.btnSaveAs = document.getElementById('btn-save-as');
    this.tabBarEl = document.getElementById('tab-bar');
    this.btnNewTab = document.getElementById('btn-new-tab');
    this.lineNumbersEl = document.getElementById('line-numbers');
    this.statusCountsEl = document.getElementById('status-counts');
    this.statusMessageEl = document.getElementById('status-message');

    // UI Managers
    this.themeManager = new ThemeManager();
    this.scrollManager = new ScrollManager(this.inputArea, this.previewPane);
    this.splitterManager = new SplitterManager(this.container, this.splitter, this.editorPane, this.previewPane);

    const viewButtons = {
      btnEditor: document.getElementById('btn-view-editor'),
      btnSplit: document.getElementById('btn-view-split'),
      btnPreview: document.getElementById('btn-view-preview')
    };
    this.layoutManager = new LayoutManager(
      this.container,
      this.editorPane,
      this.previewPane,
      this.btnToggle,
      viewButtons
    );

    this.editorMetrics = new EditorMetricsManager(
      this.inputArea,
      this.lineNumbersEl,
      this.statusCountsEl
    );

    this.tabManager = new TabManager(this.tabBarEl, this.btnNewTab, {
      onActivate: (tab) => this.handleTabActivate(tab),
      onSaveState: (tab) => this.handleTabSaveState(tab),
      onConfirmDiscard: (tab) => this.handleTabConfirmDiscard(tab),
      onClose: () => this.syncDocumentState(),
      onExternalReload: (tab) => this.handleTabExternalReload(tab),
      onPromptReload: (tab, file) => this.handleTabPromptReload(tab, file)
    });
  }

  async init() {
    this.themeManager.init();
    this.scrollManager.init();
    this.splitterManager.init();
    this.layoutManager.init();
    this.editorMetrics.init();
    this.tabManager.init();
    this.bindEvents();

    // Initial render
    this.updatePreview();
    this.syncDocumentState();

    await this.restoreSession();

    // 복원이 끝난 뒤부터 저장한다. 복원 도중의 빈 상태가 기존 기록을 덮어쓰지 않게 한다.
    // blur 저장은 강제 종료나 Windows 종료로 beforeunload 가 오지 않는 경우에 대비한다.
    window.addEventListener('beforeunload', () => this.saveSession());
    window.addEventListener('blur', () => this.saveSession());

    // 준비 완료를 메인에 알린다. (이전 도착한 파일 열기 큐 전달)
    window.pbEditor.notifyReady();
  }

  /** 열린 파일과 화면 배치를 저장한다. 경로가 없는 새 문서는 제외된다. */
  saveSession() {
    const activeTab = this.tabManager.getActiveTab();
    if (activeTab) this.handleTabSaveState(activeTab);

    this.sessionService.save({
      layout: this.layoutManager.getCurrentLayout(),
      viewMode: this.layoutManager.getCurrentViewMode(),
      editorRatio: this.splitterManager.getRatio(),
      tabs: this.tabManager.tabs
        .filter((tab) => tab.filePath)
        .map((tab) => ({
          filePath: tab.filePath,
          scrollTop: tab.scrollTop,
          previewScrollTop: tab.previewScrollTop,
          isActive: tab === activeTab
        }))
    });
  }

  /** 마지막 종료 시의 화면 배치와 탭을 복원한다. 읽을 수 없는 파일은 건너뛴다. */
  async restoreSession() {
    const session = this.sessionService.load();
    if (!session) return;

    this.layoutManager.restore(session);
    this.splitterManager.restoreRatio(session.editorRatio);

    const savedTabs = Array.isArray(session.tabs) ? session.tabs : [];
    const results = await Promise.allSettled(
      savedTabs.map(async (tab) => ({
        ...tab,
        ...(await this.fileService.readFile(tab.filePath))
      }))
    );
    const files = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    this.tabManager.restoreTabs(files);

    const failedCount = results.length - files.length;
    if (failedCount > 0) {
      this.showStatusNotification(`이전에 열었던 파일 ${failedCount}개를 열 수 없어 제외했습니다.`, 6000);
    }
  }

  updatePreview() {
    clearTimeout(this._previewTimer);
    const html = this.markdownService.render(this.inputArea.value || '');
    this.outputArea.innerHTML = html;
  }

  /**
   * 입력이 멈춘 뒤 미리보기를 갱신한다.
   * 변환과 화면 배치는 문서 크기에 비례해 오래 걸리므로 글자마다 실행하지 않는다.
   */
  schedulePreview() {
    clearTimeout(this._previewTimer);
    this._previewTimer = setTimeout(() => {
      this.updatePreview();
      // 문서 끝에서 입력할 때 늘어난 내용이 보이도록 갱신 후 스크롤을 다시 맞춘다.
      this.scrollManager.syncPreview();
    }, PREVIEW_DELAY_MS);
  }

  /** 현재 문서 상태를 메인 프로세스에 전달한다. (창 제목 / 종료 확인) */
  syncDocumentState() {
    const activeTab = this.tabManager.getActiveTab();
    const hasDirty = this.tabManager.hasAnyDirtyTabs();
    window.pbEditor.setDocumentState({
      filePath: activeTab ? activeTab.filePath : this.currentFilePath,
      isDirty: hasDirty
    });
  }

  setDirty(isDirty) {
    const activeTab = this.tabManager.getActiveTab();
    if (activeTab) {
      activeTab.isDirty = isDirty;
      this.tabManager.render();
    }
    this.isDirty = isDirty;
    this.syncDocumentState();
  }

  handleTabActivate(tab) {
    this.inputArea.value = tab.content || '';
    this.currentFilePath = tab.filePath;
    this.isDirty = tab.isDirty;

    this.markdownService.setCurrentFilePath(tab.filePath);
    this.updatePreview();
    this.editorMetrics.update();
    this.syncDocumentState();

    // 스크롤 복원
    this.inputArea.scrollTop = tab.scrollTop || 0;
    this.previewPane.scrollTop = tab.previewScrollTop || 0;
    if (this.lineNumbersEl) {
      this.lineNumbersEl.scrollTop = this.inputArea.scrollTop;
    }
  }

  handleTabSaveState(tab) {
    tab.content = this.inputArea.value;
    tab.scrollTop = this.inputArea.scrollTop;
    tab.previewScrollTop = this.previewPane.scrollTop;
  }

  async handleTabConfirmDiscard(tab) {
    // 탭을 저장할지 확인
    return window.pbEditor.confirmDiscard(tab.id);
  }

  handleTabExternalReload(tab) {
    if (tab.id === this.tabManager.activeTabId) {
      this.inputArea.value = tab.content;
      this.updatePreview();
      this.editorMetrics.update();
      this.isDirty = false;
      this.showStatusNotification('외부 변경사항이 자동 반영되었습니다.');
    }
    this.syncDocumentState();
  }

  async handleTabPromptReload(tab, file) {
    const fileName = tab.title || '문서';
    const confirmed = confirm(
      `[${fileName}] 파일이 외부(AI 에이전트 등)에서 수정되었습니다.\n디스크의 변경사항으로 새로고침하시겠습니까?\n(취소 시 현재 편집 중인 내용이 유지됩니다)`
    );

    if (confirmed) {
      Object.assign(tab, file);
      tab.isDirty = false;
      this.tabManager.render();
      if (tab.id === this.tabManager.activeTabId) {
        this.inputArea.value = tab.content;
        this.updatePreview();
        this.setDirty(false);
        this.editorMetrics.update();
      }
      this.syncDocumentState();
      this.showStatusNotification('디스크 내용으로 새로고침되었습니다.');
    }
  }

  /** 미리보기의 로컬 링크(제목, 줄 번호, 다른 문서)를 앱 안에서 연다. */
  async handlePreviewLink(href) {
    const { hasPath, filePath, line, anchor } = this.markdownService.parseLocalLink(href);

    if (hasPath) {
      if (!filePath || !/\.(?:md|markdown)$/i.test(filePath)) {
        window.pbEditor.showMessage({
          type: 'info',
          message: '이 링크는 열 수 없습니다.',
          detail: filePath
            ? `마크다운(.md, .markdown) 문서만 열 수 있습니다.\n${filePath}`
            : '문서를 먼저 저장해야 상대 경로 링크를 열 수 있습니다. 네트워크 경로는 지원하지 않습니다.'
        });
        return;
      }
      if (!(await this.handleFileOpen(filePath))) return;
      if (!anchor) return;
      // 탭 전환 시의 스크롤 복원과 동기화가 끝난 뒤에 이동한다.
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }

    if (line !== null) {
      this.goToLine(line);
    } else {
      this.goToAnchor(anchor);
    }
  }

  goToLine(line) {
    if (this.layoutManager.getCurrentViewMode() !== 'preview') {
      this.editorMetrics.goToLine(line);
      return;
    }
    // 편집기가 숨겨져 있으면 문서 내 비율로 대응 위치를 추정한다.
    const lastIndex = this.inputArea.value.split('\n').length - 1;
    const ratio = lastIndex > 0 ? Math.min(line - 1, lastIndex) / lastIndex : 0;
    this.previewPane.scrollTop = ratio * (this.previewPane.scrollHeight - this.previewPane.clientHeight);
  }

  goToAnchor(anchor) {
    if (!anchor) {
      this.previewPane.scrollTop = 0;
      return;
    }
    const name = anchor.toLowerCase();
    const target = [...this.outputArea.querySelectorAll('[data-anchor], [id], a[name]')].find((el) =>
      [el.dataset.anchor, el.id, el.getAttribute('name')].some((v) => v && v.toLowerCase() === name)
    );
    if (!target) {
      this.showStatusNotification(`이동할 위치를 찾을 수 없습니다: #${anchor}`);
      return;
    }
    this.previewPane.scrollTop +=
      target.getBoundingClientRect().top - this.previewPane.getBoundingClientRect().top;
  }

  showStatusNotification(message, duration = 3000) {
    if (!this.statusMessageEl) return;
    this.statusMessageEl.textContent = message;
    if (this._statusTimer) clearTimeout(this._statusTimer);
    this._statusTimer = setTimeout(() => {
      if (this.statusMessageEl) this.statusMessageEl.textContent = '';
      this._statusTimer = null;
    }, duration);
  }

  bindEvents() {
    // 마크다운 입력(붙여넣기 포함) 시 프리뷰 갱신
    this.inputArea.addEventListener('input', () => {
      const activeTab = this.tabManager.getActiveTab();
      if (activeTab) {
        activeTab.content = this.inputArea.value;
      }
      this.setDirty(true);
      this.schedulePreview();
    });

    // 미리보기 링크. 웹·메일 링크는 기본 동작에 맡기면 메인 프로세스가 처리한다.
    this.outputArea.addEventListener('click', (e) => {
      const link = e.target.closest('a[href]');
      if (!link) return;
      const href = link.getAttribute('href');
      if (EXTERNAL_LINK.test(href)) return;
      e.preventDefault();
      this.handlePreviewLink(href);
    });

    // 저장 버튼 이벤트
    this.btnSave.addEventListener('click', () => this.save());
    this.btnSaveAs.addEventListener('click', () => this.save({ forceDialog: true }));

    // 단축키 핸들러
    document.addEventListener('keydown', (e) => {
      const isCmdOrCtrl = e.ctrlKey || e.metaKey;

      // 1. Ctrl + Tab / Ctrl + Shift + Tab (탭 순환)
      if (isCmdOrCtrl && e.key === 'Tab') {
        e.preventDefault();
        this.tabManager.cycleTab(e.shiftKey ? -1 : 1);
        return;
      }

      // 2. Ctrl + T (새 탭)
      if (isCmdOrCtrl && String(e.key).toLowerCase() === 't') {
        e.preventDefault();
        this.tabManager.createTab({ activate: true });
        return;
      }

      // 3. Ctrl + W (현재 탭 닫기)
      if (isCmdOrCtrl && String(e.key).toLowerCase() === 'w') {
        e.preventDefault();
        this.tabManager.closeActiveTab();
        return;
      }

      // 4. Ctrl + S (저장) / Ctrl + Shift + S (다른 이름으로 저장)
      if (isCmdOrCtrl && String(e.key).toLowerCase() === 's') {
        e.preventDefault();
        this.save({ forceDialog: e.shiftKey });
        return;
      }
    });

    // OS에서 더블클릭 또는 second-instance로 전달된 파일 열기
    window.pbEditor.onOpenFile(async (filePath) => {
      await this.handleFileOpen(filePath);
    });

    // 외부 파일 실시간 수정 이벤트 수신 (3초 디바운스 적용됨)
    window.pbEditor.onFileChanged(async (filePath) => {
      try {
        // 덮어쓰기 확인 창과 새로고침 질문이 겹치지 않도록 저장이 끝난 뒤 처리한다.
        await Promise.allSettled([this._pendingSave]);
        const file = await this.fileService.readFile(filePath);
        this.tabManager.handleExternalChange(filePath, file);
      } catch (err) {
        console.error('Failed to reload externally modified file:', filePath, err);
      }
    });

    // 탭 또는 창을 닫기 전 메인 프로세스가 저장을 요청한 경우
    window.pbEditor.onRequestSave(async (tabId) => {
      const saved = await this.saveBeforeClose(tabId);
      window.pbEditor.sendSaveResult({ saved });
    });

    // 드래그 앤 드롭 지원
    document.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    document.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();

      if (!e.dataTransfer.files || e.dataTransfer.files.length === 0) return;

      const mdFiles = [...e.dataTransfer.files].filter((f) =>
        f.name.toLowerCase().endsWith('.md') || f.name.toLowerCase().endsWith('.markdown')
      );

      if (mdFiles.length === 0) {
        window.pbEditor.showMessage({
          type: 'info',
          message: '마크다운(.md, .markdown) 파일만 열 수 있습니다.'
        });
        return;
      }

      // 여러 개를 놓으면 순서대로 우측 탭에 추가
      for (const file of mdFiles) {
        const filePath = window.pbEditor.getPathForFile(file);
        await this.handleFileOpen(filePath);
      }
    });
  }

  /** 활성 탭을 저장한다. */
  async save(options) {
    const activeTab = this.tabManager.getActiveTab();
    return activeTab ? this.saveTab(activeTab, options) : false;
  }

  /**
   * 닫기 전에 대상 탭을 저장한다. 하나라도 저장하지 못하면 중단한다.
   * @param {string|null} tabId 없으면 수정된 탭 전체
   * @returns {Promise<boolean>} 모두 저장했으면 true
   */
  async saveBeforeClose(tabId) {
    const targets = this.tabManager.tabs.filter((tab) => (tabId ? tab.id === tabId : tab.isDirty));
    for (const tab of targets) {
      // 저장 대화상자가 어느 문서의 것인지 보이도록 해당 탭을 먼저 표시한다.
      if (!tab.filePath) this.tabManager.activateTab(tab.id);
      if (!(await this.saveTab(tab))) return false;
    }
    return true;
  }

  /**
   * @param {Object} tab 저장할 탭
   * @param {{forceDialog?: boolean}} options forceDialog 면 항상 저장 대화상자를 띄운다
   * @returns {Promise<boolean>} 저장 성공 여부
   */
  async saveTab(tab, { forceDialog = false } = {}) {
    if (tab.id === this.tabManager.activeTabId) {
      tab.content = this.inputArea.value;
    }

    try {
      const targetPath = forceDialog ? null : tab.filePath;
      this._pendingSave = this.fileService.saveFile(tab.content, targetPath, {
        version: tab.version,
        format: tab.format
      });
      const result = await this._pendingSave;

      if (!result || !result.saved) {
        return false;
      }

      tab.filePath = result.filePath;
      tab.version = result.version;
      tab.title = this.tabManager.extractFileName(result.filePath);
      tab.isDirty = false;

      if (tab.id === this.tabManager.activeTabId) {
        this.currentFilePath = result.filePath;
        this.isDirty = false;
        this.markdownService.setCurrentFilePath(result.filePath);
        this.updatePreview();
      }
      this.tabManager.render();
      this.syncDocumentState();
      this.showStatusNotification('저장되었습니다.');
      return true;
    } catch (err) {
      console.error("저장 실패:", err);
      window.pbEditor.showMessage({
        type: 'error',
        message: '저장에 실패했습니다.',
        detail: getErrorDetail(err)
      });
      return false;
    }
  }

  /** @returns {Promise<boolean>} 열었으면 true */
  async handleFileOpen(filePath) {
    try {
      const file = await this.fileService.readFile(filePath);
      this.tabManager.openFile(filePath, file);
      this.showStatusNotification(`[${this.tabManager.extractFileName(filePath)}] 파일을 열었습니다.`);
      return true;
    } catch (err) {
      console.error("파일 열기 실패:", filePath, err);
      window.pbEditor.showMessage({
        type: 'error',
        message: '파일을 열 수 없습니다.',
        detail: getErrorDetail(err)
      });
      return false;
    }
  }
}

module.exports = App;
