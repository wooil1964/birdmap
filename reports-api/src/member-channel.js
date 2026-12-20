// R14: the member map's own channel into this Worker. The member Worker calls through a Cloudflare service binding with
// a shared secret (MEMBER_SUBMIT_KEY, set in both Workers with `wrangler secret put`). A member is already signed in and
// approved there, so the bot check (Turnstile) and the browser Origin check are not used on this channel; everything
// else is the existing code: breeding block, duplicates, protected-species points, auto-publication, daily limits (per
// member instead of per IP), owner proof and withdrawal. Only report submission, owner withdrawal and receipt status
// are reachable this way. Without the secret configured the channel does not exist.
import { WorkerError, sha256Hex } from './shared.js';

const PATHS = [/^\/reports$/, /^\/reports\/[0-9a-f-]{36}\/withdraw$/, /^\/reports\/[0-9a-f-]{36}\/status$/];

export async function memberChannel(request, env, url) {
  const given = request.headers.get('X-Birdmap-Member-Key');
  if (given === null) return null;
  const key = env.MEMBER_SUBMIT_KEY;
  if (typeof key !== 'string' || key.length < 32) throw new WorkerError('MEMBER_CHANNEL_DISABLED', '회원 제보 경로가 설정되지 않았습니다.', 403);
  // compare digests, not the strings: equal length, no early exit on the secret itself
  if (await sha256Hex('member-channel:' + given) !== await sha256Hex('member-channel:' + key)) throw new WorkerError('MEMBER_CHANNEL_REJECTED', '회원 제보 경로 인증에 실패했습니다.', 403);
  const ref = request.headers.get('X-Birdmap-Member-Ref');
  if (typeof ref !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ref)) throw new WorkerError('MEMBER_REF_INVALID', '회원 식별값 형식이 아닙니다.', 400);
  const allowed = (request.method === 'POST' && (PATHS[0].test(url.pathname) || PATHS[1].test(url.pathname))) || (request.method === 'GET' && PATHS[2].test(url.pathname));
  if (!allowed) throw new WorkerError('NOT_FOUND', 'Unknown endpoint', 404);
  return { ref };
}
