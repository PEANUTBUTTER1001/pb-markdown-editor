const STORAGE_KEY = 'pb-editor-session';

// 마지막 화면 상태(열린 파일, 레이아웃, 스크롤)를 보관한다.
// 문서 내용은 저장하지 않으며, 복원 시 디스크에서 다시 읽는다.
class SessionService {
  /** @returns {Object|null} 저장된 상태. 없거나 손상되었으면 null */
  load() {
    try {
      const session = JSON.parse(localStorage.getItem(STORAGE_KEY));
      return session && typeof session === 'object' ? session : null;
    } catch (err) {
      console.error('세션 상태를 읽지 못했습니다:', err);
      return null;
    }
  }

  /** @param {Object} session */
  save(session) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    } catch (err) {
      console.error('세션 상태를 저장하지 못했습니다:', err);
    }
  }
}

module.exports = SessionService;
