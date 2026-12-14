export const THREADS_AUTHORIZE_URL = 'https://www.threads.com/oauth/authorize';

export function isThreadsAuthorizationUrl(url: URL) {
  return url.protocol === 'https:' && url.pathname === '/oauth/authorize' &&
    !url.port && !url.username && !url.password &&
    ['threads.net', 'www.threads.net', 'threads.com', 'www.threads.com'].includes(url.hostname);
}
