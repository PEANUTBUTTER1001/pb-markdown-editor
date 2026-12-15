// 파일 접근은 전부 메인 프로세스가 수행한다.
// 이 클래스는 preload 가 노출한 브릿지(window.pbEditor)를 감싸는 얇은 래퍼다.
class FileService {
  /**
   * @param {string} content 저장할 내용
   * @param {string|null} filePath 없으면 저장 대화상자가 열린다
   * @param {{version?: string, format?: Object}} source 디스크 내용의 버전과 원본 형식
   * @returns {Promise<{saved: boolean, filePath?: string, version?: string}>}
   */
  async saveFile(content, filePath = null, source = {}) {
    return window.pbEditor.saveFile(content, filePath, source);
  }

  /**
   * @param {string} filePath
   * @returns {Promise<{content: string, version: string, format: Object}>}
   */
  async readFile(filePath) {
    return window.pbEditor.readFile(filePath);
  }
}

module.exports = FileService;
