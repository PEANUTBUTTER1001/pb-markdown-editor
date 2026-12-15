// 구분선을 끄는 동안 매 프레임 전체를 다시 재지 않도록 폭 변경이 멈춘 뒤 갱신한다.
const RESIZE_DELAY_MS = 100;

class EditorMetricsManager {
  /**
   * @param {HTMLTextAreaElement} textarea
   * @param {HTMLElement} lineNumbersEl
   * @param {HTMLElement} statusCountsEl
   */
  constructor(textarea, lineNumbersEl, statusCountsEl) {
    this.textarea = textarea;
    this.lineNumbersEl = lineNumbersEl;
    this.statusCountsEl = statusCountsEl;

    this.mirrorEl = null;
    this.animationFrameId = null;
    this.resizeTimer = null;

    // 마지막으로 측정한 줄 내용, 줄별 높이, 측정 당시 편집기 폭
    this.lines = [];
    this.heights = [];
    this.measuredWidth = null;
    this.rowHeights = []; // 줄 번호 요소에 적용된 높이
  }

  init() {
    this.createMirror();
    this.bindEvents();
    this.update();
  }

  createMirror() {
    this.mirrorEl = document.createElement('div');
    this.mirrorEl.id = 'editor-mirror';
    this.mirrorEl.style.position = 'absolute';
    this.mirrorEl.style.top = '-99999px';
    this.mirrorEl.style.left = '-99999px';
    this.mirrorEl.style.visibility = 'hidden';
    this.mirrorEl.style.pointerEvents = 'none';
    this.mirrorEl.style.fontFamily = getComputedStyle(this.textarea).fontFamily;
    this.mirrorEl.style.fontSize = '14px';
    this.mirrorEl.style.lineHeight = '1.5';
    this.mirrorEl.style.whiteSpace = 'pre-wrap';
    this.mirrorEl.style.wordBreak = 'break-word';
    this.mirrorEl.style.boxSizing = 'border-box';
    document.body.appendChild(this.mirrorEl);
  }

  bindEvents() {
    // 텍스트 변경 시 줄 번호 및 글자 수 갱신
    this.textarea.addEventListener('input', () => this.scheduleUpdate());

    // 에디터 수직 스크롤 시 줄 번호 거터도 수직 스크롤 동기화
    this.textarea.addEventListener('scroll', () => {
      if (this.lineNumbersEl) {
        this.lineNumbersEl.scrollTop = this.textarea.scrollTop;
      }
    });

    // 창 크기, 구분선, 보기 모드 변경으로 편집기 폭이 바뀌면 줄바꿈 높이 재계산
    new ResizeObserver(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.update(), RESIZE_DELAY_MS);
    }).observe(this.textarea);
  }

  scheduleUpdate() {
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
    }
    this.animationFrameId = requestAnimationFrame(() => {
      this.update();
      this.animationFrameId = null;
    });
  }

  update() {
    const text = this.textarea.value || '';
    this.updateCounts(text);
    this.updateLineNumbers(text);
  }

  /**
   * 해당 줄을 선택하고 보이도록 스크롤한다. 범위를 벗어나면 마지막 줄로 이동한다.
   * @param {number} line 1부터 시작
   */
  goToLine(line) {
    const lines = this.textarea.value.split('\n');
    const index = Math.min(Math.max(line, 1), lines.length) - 1;
    const start = lines.slice(0, index).reduce((sum, text) => sum + text.length + 1, 0);

    this.textarea.focus({ preventScroll: true });
    this.textarea.setSelectionRange(start, start + lines[index].length);

    // 자동 줄바꿈된 줄이 있으므로 줄 번호 요소의 실제 위치를 사용한다.
    this.update();
    const rows = this.lineNumbersEl.children;
    this.textarea.scrollTop = rows[index].offsetTop - rows[0].offsetTop;
  }

  updateCounts(text) {
    if (!this.statusCountsEl) return;
    const totalChars = text.length;
    const nonSpaceChars = text.replace(/\s/g, '').length;
    const lines = text.split('\n');
    const totalLines = text === '' ? 1 : lines.length;

    this.statusCountsEl.textContent = `글자 수: ${totalChars.toLocaleString()}자 (공백 제외: ${nonSpaceChars.toLocaleString()}자) | 줄 수: ${totalLines.toLocaleString()}줄`;
  }

  /**
   * 줄 번호를 갱신한다. 높이 측정은 비용이 크므로 이전과 달라진 줄만 다시 잰다.
   * 편집기 폭이 바뀌면 자동 줄바꿈 위치가 달라지므로 전체를 다시 잰다.
   */
  updateLineNumbers(text) {
    if (!this.lineNumbersEl || !this.mirrorEl) return;

    // 편집기가 숨겨져 있으면 폭을 알 수 없다. 다시 보일 때 ResizeObserver 가 갱신한다.
    const clientWidth = this.textarea.clientWidth;
    if (clientWidth === 0) return;

    const lines = text.split('\n');
    let start = 0;
    let oldEnd = this.lines.length;
    let newEnd = lines.length;
    if (clientWidth === this.measuredWidth) {
      while (start < oldEnd && start < newEnd && this.lines[start] === lines[start]) start++;
      while (oldEnd > start && newEnd > start && this.lines[oldEnd - 1] === lines[newEnd - 1]) {
        oldEnd--;
        newEnd--;
      }
    }

    this.heights = [
      ...this.heights.slice(0, start),
      ...this.measureHeights(lines.slice(start, newEnd), clientWidth),
      ...this.heights.slice(oldEnd)
    ];
    this.lines = lines;
    this.measuredWidth = clientWidth;
    this.renderLineNumbers();

    // 스크롤 위치 재동기화
    this.lineNumbersEl.scrollTop = this.textarea.scrollTop;
  }

  /** 미러 div 에 줄을 배치해 자동 줄바꿈이 반영된 높이를 잰다. */
  measureHeights(lines, clientWidth) {
    if (lines.length === 0) return [];

    // 미러 div 의 폭을 textarea 의 실제 텍스트 영역 폭과 일치시킴
    const style = getComputedStyle(this.textarea);
    const paddingLeft = parseFloat(style.paddingLeft) || 16;
    const paddingRight = parseFloat(style.paddingRight) || 16;
    this.mirrorEl.style.width = Math.max(50, clientWidth - paddingLeft - paddingRight) + 'px';

    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      const lineDiv = document.createElement('div');
      lineDiv.textContent = line || ' ';
      fragment.appendChild(lineDiv);
    }
    this.mirrorEl.replaceChildren(fragment);
    const heights = Array.from(this.mirrorEl.children, (lineDiv) => lineDiv.offsetHeight);
    this.mirrorEl.replaceChildren();
    return heights;
  }

  /** 줄 번호 요소의 개수와 높이를 맞춘다. 달라진 요소만 변경한다. */
  renderLineNumbers() {
    const rows = this.lineNumbersEl.children;
    while (rows.length > this.heights.length) this.lineNumbersEl.lastChild.remove();

    const fragment = document.createDocumentFragment();
    this.heights.forEach((height, i) => {
      if (i < this.rowHeights.length && this.rowHeights[i] === height) return;
      let row = rows[i];
      if (!row) {
        row = document.createElement('div');
        row.className = 'line-number';
        row.textContent = String(i + 1);
        fragment.appendChild(row);
      }
      row.style.height = height + 'px';
    });
    this.lineNumbersEl.appendChild(fragment);
    this.rowHeights = this.heights;
  }
}

module.exports = EditorMetricsManager;
