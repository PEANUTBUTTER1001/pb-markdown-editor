class ScrollManager {
  constructor(inputArea, previewPane) {
    this.inputArea = inputArea;
    this.previewPane = previewPane;
    
    this.isSyncingLeft = false;
    this.isSyncingRight = false;
  }

  /** 편집기의 스크롤 비율에 미리보기를 맞춘다. 편집기에 스크롤이 없으면 그대로 둔다. */
  syncPreview() {
    const inputRange = this.inputArea.scrollHeight - this.inputArea.clientHeight;
    if (inputRange <= 0) return;
    const before = this.previewPane.scrollTop;
    const previewRange = this.previewPane.scrollHeight - this.previewPane.clientHeight;
    this.previewPane.scrollTop = (this.inputArea.scrollTop / inputRange) * previewRange;
    // 이 변경으로 생기는 scroll 이벤트가 편집기를 되돌려 움직이지 않게 한다.
    if (this.previewPane.scrollTop !== before) this.isSyncingRight = true;
  }

  init() {
    this.inputArea.addEventListener('scroll', () => {
      if (!this.isSyncingLeft) {
        this.isSyncingRight = true;
        const percentage = this.inputArea.scrollTop / (this.inputArea.scrollHeight - this.inputArea.clientHeight) || 0;
        this.previewPane.scrollTop = percentage * (this.previewPane.scrollHeight - this.previewPane.clientHeight);
      }
      this.isSyncingLeft = false;
    });

    this.previewPane.addEventListener('scroll', () => {
      if (!this.isSyncingRight) {
        this.isSyncingLeft = true;
        const percentage = this.previewPane.scrollTop / (this.previewPane.scrollHeight - this.previewPane.clientHeight) || 0;
        this.inputArea.scrollTop = percentage * (this.inputArea.scrollHeight - this.inputArea.clientHeight);
      }
      this.isSyncingRight = false;
    });
  }
}

module.exports = ScrollManager;
