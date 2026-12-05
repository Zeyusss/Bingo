// What happens after the password was accepted.
//
// The cart and wishlist loads go through the shared request queue in
// axiosInstance, which pauses itself on a 429 and retries with a backoff capped
// at 30s. Waiting for them before navigating meant a buyer whose password was
// already accepted could sit on /login for as long as that queue was backed off,
// which is indistinguishable from a failed sign-in.
//
// So navigate first, then load. Each load reports its own failure, so the caller
// can say which one did not arrive instead of leaving the buyer with an empty
// cart and no explanation.

export type AfterLoginLoadFailure = {
  cart: unknown | null;
  wishlist: unknown | null;
  /** Resolves true when both loads arrived, false when one failed again. */
  retry: () => Promise<boolean>;
};

type AfterLoginOptions = {
  user: unknown;
  navigate: (path: string) => void;
  loadCart: (user: any) => Promise<void>;
  loadWishlist: (user: any) => Promise<void>;
  onLoadError?: (failure: AfterLoginLoadFailure) => void;
};

export const afterLogin = async (options: AfterLoginOptions): Promise<void> => {
  options.navigate("/");
  await loadAfterLogin(options);
};

const loadAfterLogin = async ({
  user,
  loadCart,
  loadWishlist,
  onLoadError,
  navigate,
}: AfterLoginOptions): Promise<boolean> => {
  const [cart, wishlist] = await Promise.allSettled([loadCart(user), loadWishlist(user)]);
  const cartError = cart.status === "rejected" ? cart.reason : null;
  const wishlistError = wishlist.status === "rejected" ? wishlist.reason : null;

  if (!cartError && !wishlistError) return true;

  if (onLoadError) {
    onLoadError({
      cart: cartError,
      wishlist: wishlistError,
      retry: () => loadAfterLogin({ user, loadCart, loadWishlist, onLoadError, navigate }),
    });
  }
  return false;
};
