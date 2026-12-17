import crypto from 'node:crypto';
import { HttpError } from './errors.js';
import { verifyJwt } from './jwt.js';
import { pkcePair } from './platforms/http.js';
import { PLATFORM_NAMES } from './platforms/rules.js';

/**
 * The OAuth connect flow, shared by the hosted page (browser redirects) and the
 * `npm run connect` CLI (sign-in link printed, redirect URL pasted back).
 */
export function createOauthFlow({ repo, drivers, config }) {
  const redirectUriFor = (platform) => `${config.publicUrl}/oauth/${platform}/callback`;
  const oauthDriver = (platform) => drivers.available(platform).find((d) => d.oauth);

  /** Validates a connect-link JWT and returns the profile it grants access to. */
  function context(token) {
    const claims = verifyJwt(token, config.jwtSecret);
    if (!claims) throw new HttpError(401, 'this link is invalid or has expired');
    const profile = repo.profileById(claims.pid);
    if (!profile) throw new HttpError(404, 'profile no longer exists');
    return { claims, profile, platforms: claims.pl ?? PLATFORM_NAMES };
  }

  return {
    redirectUriFor,
    context,

    /** Records a one-time state and returns the provider's sign-in URL. */
    start({ platform, connectToken }) {
      const ctx = context(connectToken);
      if (!ctx.platforms.includes(platform)) throw new HttpError(400, 'platform not allowed by this link');
      const driver = oauthDriver(platform);
      if (!driver) throw new HttpError(400, `${platform} OAuth is not configured on this server`);
      const state = crypto.randomBytes(24).toString('base64url');
      const pkce = driver.usesPkce ? pkcePair() : null;
      repo.saveOauthState({ state, platform, connectToken, codeVerifier: pkce?.verifier });
      return {
        state,
        url: driver.authorizeUrl({ redirectUri: redirectUriFor(platform), state, codeChallenge: pkce?.challenge }),
      };
    },

    /** Consumes a state. Returns null if it is unknown, expired, used, or for another platform. */
    takeState(platform, state) {
      const row = state ? repo.takeOauthState(String(state)) : null;
      return row && row.platform === platform ? row : null;
    },

    /** Exchanges the code from the provider's redirect and stores the account. */
    async complete(row, { code, error, errorDescription }) {
      const { profile } = context(row.connect_token);
      if (error) throw new HttpError(400, String(errorDescription ?? error));
      if (!code) throw new HttpError(400, 'no authorization code returned');
      const driver = oauthDriver(row.platform);
      if (!driver) throw new HttpError(400, 'OAuth is not configured');
      const { handle, credentials } = await driver.exchange({
        code: String(code),
        redirectUri: redirectUriFor(row.platform),
        codeVerifier: row.code_verifier,
      });
      repo.upsertSocialAccount({ profileId: profile.id, platform: row.platform, handle, driver: driver.name, credentials });
      return { profile, handle };
    },
  };
}
