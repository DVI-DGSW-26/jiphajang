import { apiBase, clearToken, getToken, markAuthenticated, setToken } from './auth.ts';
import { connectionSettled, isOffline, waitForConnection } from './connection.ts';
import { isSessionExpired, waitForLogin } from './session.ts';

/** 서버가 2xx가 아닌 답을 줬어요. 401은 화면이 로그인으로 안내해요 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * **세션 쿠키로 인증하는 경로.** 토큰을 붙이지 않아요 — 갱신을 부를 때의 토큰은
 * 이미 만료됐거나 만료 직전이라 신원을 증명할 수 없어요.
 */
const COOKIE_AUTH_PATHS = new Set(['/auth/refresh', '/auth/logout']);

/**
 * 오류 문구를 꺼내요. 서버와 맞춘 모양은 `{ "message": "사람이 읽을 문구" }`예요.
 * JSON이 아니면 본문 글자를 그대로 써요(프록시가 준 HTML 오류 쪽은 너무 길어 버려요).
 */
async function readErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === 'object' && 'message' in body && typeof body.message === 'string') {
      return body.message;
    }
  } catch {
    // JSON이 아니에요. 아래에서 글자 그대로 써요.
  }
  return text.trimStart().startsWith('<') ? '' : text.trim();
}

/** 한 번 보내요. 갱신·재로그인 뒤 같은 요청을 다시 보낼 때도 써요 */
function send(path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  const cookieAuth = COOKIE_AUTH_PATHS.has(path);
  const token = getToken();
  if (!cookieAuth && token) headers.set('Authorization', `Bearer ${token}`);

  return fetch(`${apiBase()}${path}`, {
    ...init,
    headers,
    ...(cookieAuth ? { credentials: 'include' as const } : {}),
  });
}

/** `/auth/me`가 한 번 통했는가. 그 뒤의 401만 만료로 봐요 */
let signedIn = false;

/** 다시 보내도 결과가 같은 요청만 연결을 기다려요. POST는 두 번 들어갈 수 있어 기다리지 않아요 */
const RETRY_METHODS = new Set(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']);
/** 서버가 다시 켜지는 중이거나 앞단 프록시가 서버에 닿지 못했어요 */
const RETRY_STATUS = new Set([502, 503, 504]);

/**
 * 연결이 끊겼으면 다시 연결될 때까지 기다렸다가 보내요 (`lib/connection.ts`).
 * 들어오기 전과 `/auth/*`는 기다리지 않아요 — 로그인 화면이 오류를 보여줘요.
 */
async function sendWhenConnected(path: string, init: RequestInit): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  if (!signedIn || path.startsWith('/auth/') || !RETRY_METHODS.has(method)) {
    return send(path, init);
  }

  // 줄에서 나와 보내는 중이면 결과가 무엇이든 다음 요청을 내보내야 해요
  let queued = false;
  if (isOffline()) {
    await waitForConnection(init.signal);
    queued = true;
  }
  for (;;) {
    let response: Response | null = null;
    try {
      response = await send(path, init);
    } catch (error) {
      // fetch는 연결 실패를 TypeError로 알려요. 끊은 요청(AbortError)은 기다리지 않아요
      if (init.signal?.aborted || !(error instanceof TypeError)) {
        if (queued) connectionSettled();
        throw error;
      }
    }
    if (response && !RETRY_STATUS.has(response.status)) {
      if (queued) connectionSettled();
      return response;
    }
    await waitForConnection(init.signal, queued);
    queued = true;
  }
}

/** 여러 요청이 한꺼번에 401을 받아도 갱신은 한 번만 불러요 */
let refreshing: Promise<boolean> | null = null;

function refreshAfter401(): Promise<boolean> {
  refreshing ??= refreshToken()
    .then(
      () => true,
      () => false,
    )
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

/**
 * 서버를 부르는 유일한 자리. 화면에서 `fetch`를 직접 쓰지 않아요.
 *
 * 토큰이 없으면 헤더를 붙이지 않아요 — 서버가 401을 주고 화면이 로그인으로 안내해요.
 * 여기서 로그인으로 보내지 않아요. 이동은 화면의 일이에요 (`AuthGate`).
 *
 * **들어온 뒤의 401은 만료예요.** 갱신을 한 번 해 보고, 안 되면 다시 로그인할 때까지
 * 기다렸다가 같은 요청을 다시 보내요 (`lib/session.ts`). 부른 쪽은 실패를 보지 않아요.
 * `/auth/*`는 기다리지 않아요 — 로그인 확인 자체라 기다리면 풀리지 않아요.
 *
 * **연결이 끊겨도** 실패시키지 않고 다시 연결될 때까지 기다려요 (`sendWhenConnected`).
 */
export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response = await sendWhenConnected(path, init);

  if (response.status === 401 && signedIn && !path.startsWith('/auth/')) {
    if (!isSessionExpired() && (await refreshAfter401())) {
      response = await sendWhenConnected(path, init);
    }
    while (response.status === 401) {
      await waitForLogin(init.signal);
      response = await sendWhenConnected(path, init);
    }
  }

  if (!response.ok) {
    // 서버가 준 문구가 있으면 그대로 보여줘요. 화면에서 이유를 지어내지 않아요.
    const message = await readErrorMessage(response);
    throw new ApiError(response.status, message || `서버가 ${response.status}로 답했어요.`);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/**
 * 로그인한 사람 (`GET /auth/me`). **권한은 이 응답으로만 판단해요** — 토큰 안의 롤을
 * 직접 읽지 않아요. 모양은 `docs/auth.md`에서 서버와 맞춘 것이에요.
 */
export interface AuthMe {
  name: string;
  /** 보고자는 쓰고 고칠 수 있고, 열람자는 내려받기만 해요 (`docs/requirements.md`) */
  role: 'REPORTER' | 'VIEWER';
}

export async function fetchMe(signal?: AbortSignal): Promise<AuthMe> {
  const me = await apiFetch<AuthMe>('/auth/me', signal ? { signal } : {});
  // 토큰이 실제로 통했어요. 이제서야 자동 재로그인을 한 번 더 쓸 수 있게 풀어요.
  markAuthenticated();
  signedIn = true;
  return me;
}

/**
 * 토큰 갱신 (`GET /auth/refresh`). 받은 토큰은 보관만 하고 **수명(초)만** 돌려줘요.
 *
 * 쿠키가 `SameSite=Lax`면 화면과 API가 같은 사이트여야 실려요. 개발 중에는 401이
 * 정상일 수 있어요 — 그래서 실패해도 로그아웃시키지 않아요 (`AuthGate`).
 */
export async function refreshToken(): Promise<number> {
  const data = await apiFetch<{ token: string; expiresIn: number }>('/auth/refresh');
  setToken(data.token);
  return data.expiresIn;
}

/**
 * 로그아웃 (`POST /auth/logout`). 통합 로그인까지 끝나서 다른 사내 서비스에서도 로그아웃돼요.
 * 서버는 새 토큰이 안 나오게 막을 뿐이고, 이미 받은 토큰은
 * 만료까지 살아 있어요 — **화면이 토큰을 지워야 로그아웃이 끝나요.**
 *
 * 그래서 **요청이 실패해도 토큰을 지워요.** 공용 PC에 토큰이 남는 쪽이 더 위험해요.
 */
export async function logout(): Promise<void> {
  let ssoEnded: boolean | undefined = false;
  try {
    ({ ssoEnded } = await apiFetch<{ ssoEnded?: boolean }>('/auth/logout', { method: 'POST' }));
  } catch {
    // 서버 세션이 남아요. 토큰은 아래에서 지워요.
  }
  clearToken();
  if (!ssoEnded) {
    window.alert(
      '이 서비스에서만 로그아웃했어요. 다른 사내 서비스는 로그인되어 있을 수 있으니 서비스 허브에서 로그아웃해 주세요.',
    );
  }
  window.location.assign('/');
}

/** 다음 갱신까지 기다릴 밀리초. 만료 1분 전, 그래도 30초보다 자주 부르지 않아요 */
export function nextRefreshDelayMs(expiresIn: number): number {
  return Math.max(expiresIn - 60, 30) * 1000;
}
