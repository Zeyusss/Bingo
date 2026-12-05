// What happens after the password was accepted.
//
// The cart and wishlist loads go through the shared request queue in
// axiosInstance, which pauses itself on a 429 and retries with a backoff capped
// at 30s. Waiting for them before navigating meant a buyer whose password was
// already accepted could sit on /login for as long as that queue was backed off,
// which is indistinguishable from a failed sign-in.
//
// So navigate first, then load. A load that fails is reported through
// onLoadError rather than swallowed, and the buyer stays signed in on the page
// they landed on, with the cart filling in on the next successful load.

type AfterLoginOptions = {
  user: unknown;
  navigate: (path: string) => void;
  loadCart: (user: any) => Promise<void>;
  loadWishlist: (user: any) => Promise<void>;
  onLoadError?: (error: unknown) => void;
};

export const afterLogin = async ({
  user,
  navigate,
  loadCart,
  loadWishlist,
  onLoadError,
}: AfterLoginOptions): Promise<void> => {
  navigate("/");

  try {
    await Promise.all([loadCart(user), loadWishlist(user)]);
  } catch (error) {
    if (onLoadError) onLoadError(error);
  }
};
