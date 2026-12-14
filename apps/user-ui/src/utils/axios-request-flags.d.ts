// The flag the shared instance reads off a request config, declared where the
// compiler can see it: `quiet` keeps a background request from toasting. Without
// this, a caller has to cast the config to any, and a flag nobody declared is a flag
// nobody can find.
//
// `noRateLimitRetry` used to sit beside it, for a caller that owned its own 429
// retries. Nothing retries a 429 any more - packages/utils/http/retry-policy.ts says
// why - so the flag had nothing left to switch off and is gone.
import "axios";

declare module "axios" {
  export interface AxiosRequestConfig {
    quiet?: boolean;
  }
}
