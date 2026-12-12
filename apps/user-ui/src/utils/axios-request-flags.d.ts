// Two flags the shared instance reads off a request config, declared where the
// compiler can see them. `quiet` keeps a background request from toasting, and
// `noRateLimitRetry` tells the 429 interceptor that the caller owns its own
// retries - the settle poll does, because it counts refusals and honours the wait
// the server named. Without this, a caller has to cast the config to any, and a
// flag nobody declared is a flag nobody can find.
import "axios";

declare module "axios" {
  export interface AxiosRequestConfig {
    quiet?: boolean;
    noRateLimitRetry?: boolean;
  }
}
