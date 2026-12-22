import { create } from "zustand";
import { persist } from "zustand/middleware";
import * as cartApi from '../services/cartApi';
import * as wishlistApi from '../services/wishlistApi';
import { trackEvent } from "../utils/trackEvent";
import { errorMessage, isClientRejection } from "../utils/api-error";
import toast from "react-hot-toast";
import { isLine, lineKeyOf, type SelectedOptions } from "../utils/variant-key";
import { mergeCartLines, mergeWishlist, pendingKeyOf } from "../utils/cart-merge";
import { rememberCartOwnerThisTab, forgetCartOwnerThisTab } from "../utils/cart-owner-this-tab";

// The newest quantity request for each cart line, keyed by product and variant.
// A line's buttons can be clicked again before the first answer arrives; without
// this, a slow failure for the earlier click rolls the line back to a number a
// later, successful click had already replaced.
const quantityRequests = new Map<string, number>();

type Product = {
  id: string;
  title: string;
  price: number;
  image: string;
  quantity?: number;
  shopId: string;
  stock?: number;
  slug?: string;
  /** Which variant of the product this line is. "" or absent: no options. */
  variantKey?: string;
  selectedOptions?: SelectedOptions;
};

type Store = {
  cart: Product[];
  wishlist: Product[];
  compare: Product[];
  showSideCart: boolean;
  showLoginPrompt: {
    show: boolean;
    action: "cart" | "wishlist" | "chat" | null;
  };
  showPersonalizationModal: {
    show: boolean;
    type: "required" | "optional" | null;
    product: any;
  };
  isLoadingCart: boolean;
  isLoadingWishlist: boolean;
  addToCart: (
    product: Product,
    user: any,
    location: any,
    deviceInfo: any
  ) => void;
  /** variantKey names one line; left out, every line of the product goes. */
  removeFromCart: (
    id: string,
    user: any,
    location: any,
    deviceInfo: any,
    variantKey?: string
  ) => void;
  updateCartItemQuantity: (
    id: string,
    quantity: number,
    user: any,
    location: any,
    deviceInfo: any,
    variantKey?: string
  ) => Promise<void>;
  addToWishlist: (
    product: Product,
    user: any,
    location: any,
    deviceInfo: string
  ) => void;
  removeFromWishlist: (
    id: string,
    user: any,
    location: any,
    deviceInfo: any
  ) => void;
  addToCompare: (product: Product) => void;
  removeFromCompare: (id: string) => void;
  toggleSideCart: () => void;
  closeSideCart: () => void;
  closeLoginPrompt: () => void;
  showChatLoginPrompt: () => void;
  showPersonalizationPrompt: (type: "required" | "optional", product: any) => void;
  closePersonalizationModal: () => void;
  clearCart: () => void;
  clearWishlist: () => void;
  clearAllUserData: () => void;
  clearSessionData: () => void;
  getAuthenticatedCart: (user: any) => Product[];
  loadCartFromBackend: (user: any) => Promise<void>;
  loadWishlistFromBackend: (user: any) => Promise<void>;
  syncCartWithBackend: boolean;
  syncWishlistWithBackend: boolean;
  /** Lines ("<product id>|<variant key>") whose add request is still in flight. */
  addingToCartIds: string[];
  /** Quantity writes still in flight, as "<product id>::<variant>". */
  updatingQuantityIds: string[];
  /** The buyer whose cart is in the store, so another buyer's lines are never merged in. */
  cartOwnerId: string | null;
};

export const useStore = create<Store>()(
  persist(
    (set, get) => ({
      cart: [],
      wishlist: [],
      compare: [],
      showSideCart: false,
      showLoginPrompt: { show: false, action: null },
      showPersonalizationModal: { show: false, type: null, product: null },
      isLoadingCart: false,
      isLoadingWishlist: false,
      syncCartWithBackend: true,
      syncWishlistWithBackend: true,
      addingToCartIds: [],
      updatingQuantityIds: [],
      cartOwnerId: null,

      addToCart: async (product, user, location, deviceInfo) => {
        if (!user?.id) {
          set({ showLoginPrompt: { show: true, action: "cart" } });
          return;
        }

        // A double-click sends a second add before the first response lands.
        // The server now handles that safely, but the buyer should still get
        // one item per click, so a second add for the same product is dropped
        // while the first is in flight.
        // The pending key names the variant too: two sizes of one shirt are two
        // adds, and only a repeat of the same size is the double-click.
        const localKey = lineKeyOf(product);
        // One key format everywhere: the cart merge looks a line up with
        // pendingKeyOf, so an add recorded under any other shape would not be
        // seen as pending and the line it added could be dropped by a load that
        // answered with a snapshot taken before the add.
        const pendingId = product?.id
          ? pendingKeyOf({ id: product.id, variantKey: localKey })
          : undefined;
        if (pendingId && get().addingToCartIds.includes(pendingId)) return;
        if (pendingId) {
          set((state) => ({
            addingToCartIds: [...state.addingToCartIds, pendingId],
          }));
        }

        try {
         
          const response = await cartApi.addToCart(
            product.id,
            product.quantity ?? 1,
            product.selectedOptions,
          );
          
          if (response.success) {
   
            // The server's key is the line's name; the local one is the same
            // key built from the options, for a server that did not send it.
            const lineKey: string = response.cartItem?.variantKey ?? localKey;
            set((state) => {
              const existing = state.cart?.find((item) => isLine(item, product.id, lineKey));
              const requestedQuantity = product.quantity ?? 1;
              
              if (existing) {
                return {
                  cart: state.cart.map((item) =>
                    isLine(item, product.id, lineKey)
                      ? {
                          ...item,
                          quantity: (item.quantity ?? 1) + requestedQuantity,
                        }
                      : item
                  ),
                };
              }
              
              return {
                cart: [
                  ...state.cart,
                  { ...product, variantKey: lineKey, quantity: requestedQuantity },
                ],
              };
            });

            set({ showSideCart: true });

           
            if (location && deviceInfo) {

              trackEvent({
                  userId: user?.id,
                  productId: product?.id,
                  shopId: product?.shopId,
                  action: "add_to_cart",
                  country: location?.country || "Unknown",
                  city: location?.city || "Unknown",
                  device: deviceInfo || "Unknown Device",
                }).catch(error => {
                console.warn('Analytics tracking failed (non-critical):', error);
              });
            }
          }
        } catch (error) {
          console.error('Error adding to cart:', error);

          // The server refused the add (not enough stock, product gone). Adding
          // it locally anyway showed a cart that checkout could not honour.
          if (isClientRejection(error)) {
            toast.error(errorMessage(error, 'This item could not be added to your cart.'));
            // A product with sizes or colors cannot be added from a card that
            // has no picker: the product page is where the choice is made.
            if ((error as { code?: string }).code === 'INVALID_OPTIONS' && product.slug) {
              window.location.assign(`/product/${product.slug}`);
            }
            return;
          }

          console.warn('Backend unavailable - adding to cart locally only');
          

          set((state) => {
            const existing = state.cart?.find((item) => isLine(item, product.id, localKey));
            const requestedQuantity = product.quantity ?? 1;
            
            if (existing) {
              return {
                cart: state.cart.map((item) =>
                  isLine(item, product.id, localKey)
                    ? {
                        ...item,
                        quantity: (item.quantity ?? 1) + requestedQuantity,
                      }
                    : item
                ),
              };
            }
            
            return {
              cart: [
                ...state.cart,
                { ...product, variantKey: localKey, quantity: requestedQuantity },
              ],
            };
          });

          set({ showSideCart: true });
        } finally {
          if (pendingId) {
            set((state) => ({
              addingToCartIds: state.addingToCartIds.filter((id) => id !== pendingId),
            }));
          }
        }
      },

 
      removeFromCart: async (id, user, location, deviceInfo, variantKey) => {
        if (!user?.id) return;

        // With a key: that one line. Without: every line of the product.
        const inLines = (item: Product) =>
          variantKey === undefined ? item.id === id : isLine(item, id, variantKey);

        try {

          const response = await cartApi.removeFromCart(id, variantKey);
          
          if (response.success) {
           
            const removeProduct = get().cart.find(inLines);
            

            set((state) => ({
              cart: state.cart?.filter((item) => !inLines(item)),
            }));

        
            if (location && deviceInfo && removeProduct) {

              trackEvent({
                  userId: user?.id,
                  productId: removeProduct?.id,
                  shopId: removeProduct?.shopId,
                  action: "remove_from_cart",
                  country: location?.country || "Unknown",
                  city: location?.city || "Unknown",
                  device: deviceInfo || "Unknown Device",
                }).catch(error => {
                console.warn('Analytics tracking failed (non-critical):', error);
              });
            }
          }
        } catch (error) {
          console.error('Error removing from cart:', error);

          // A refused remove (already gone, not yours) must not hide the item
          // locally: it came straight back on the next cart load.
          if (isClientRejection(error)) {
            toast.error(errorMessage(error, 'This item could not be removed from your cart.'));
            return;
          }

          console.warn('Backend unavailable - removing from cart locally only');
          
 
          const removeProduct = get().cart.find(inLines);
          
        
          set((state) => ({
            cart: state.cart?.filter((item) => !inLines(item)),
          }));


          if (location && deviceInfo && removeProduct) {
            trackEvent({
                userId: user?.id,
                productId: removeProduct?.id,
                shopId: removeProduct?.shopId,
                action: "remove_from_cart",
                country: location?.country || "Unknown",
                city: location?.city || "Unknown",
                device: deviceInfo || "Unknown Device",
              }).catch(error => {
              console.warn('Analytics tracking failed (non-critical):', error);
            });
          }
        }
      },
      addToWishlist: async (product, user, location, deviceInfo) => {
        if (!user?.id) {
          set({ showLoginPrompt: { show: true, action: "wishlist" } });
          return;
        }

        try {

          const response = await wishlistApi.addToWishlist(product.id);
          
          if (response.success) {

            set((state) => {
              if (state.wishlist.find((item) => item.id === product.id))
                return state;
              return { wishlist: [...state.wishlist, product] };
            });


            if (location && deviceInfo) {

              trackEvent({
                  userId: user?.id,
                  productId: product?.id,
                  shopId: product?.shopId,
                  action: "add_to_wishlist",
                  country: location?.country || "Unknown",
                  city: location?.city || "Unknown",
                  device: deviceInfo || "Unknown Device",
                }).catch(error => {
                console.warn('Analytics tracking failed (non-critical):', error);
              });
            }
          }
        } catch (error) {
          console.error('Error adding to wishlist:', error);

          console.warn('Backend unavailable - adding to wishlist locally only');
          

          set((state) => {
            if (state.wishlist.find((item) => item.id === product.id))
              return state;
            return { wishlist: [...state.wishlist, product] };
          });


          if (location && deviceInfo) {
            trackEvent({
                userId: user?.id,
                productId: product?.id,
                shopId: product?.shopId,
                action: "add_to_wishlist",
                country: location?.country || "Unknown",
                city: location?.city || "Unknown",
                device: deviceInfo || "Unknown Device",
              }).catch(error => {
              console.warn('Analytics tracking failed (non-critical):', error);
            });
          }
        }
      },
      removeFromWishlist: async (id, user, location, deviceInfo) => {
        if (!user?.id) return;

        try {

          const response = await wishlistApi.removeFromWishlist(id);
          
          if (response.success) {
           
            const removeProduct = get().wishlist.find((item) => item.id === id);


            set((state) => ({
              wishlist: state.wishlist.filter((item) => item.id !== id),
            }));

           
            if (location && deviceInfo && removeProduct) {

              trackEvent({
                  userId: user?.id,
                  productId: removeProduct?.id,
                  shopId: removeProduct?.shopId,
                  action: "remove_from_wishlist",
                  country: location?.country || "Unknown",
                  city: location?.city || "Unknown",
                  device: deviceInfo || "Unknown Device",
                }).catch(error => {
                console.warn('Analytics tracking failed (non-critical):', error);
              });
            }
          }
        } catch (error) {
          console.error('Error removing from wishlist:', error);

          console.warn('Backend unavailable - removing from wishlist locally only');
          
        
          const removeProduct = get().wishlist.find((item) => item.id === id);


          set((state) => ({
            wishlist: state.wishlist.filter((item) => item.id !== id),
          }));

        
          if (location && deviceInfo && removeProduct) {
            trackEvent({
                userId: user?.id,
                productId: removeProduct?.id,
                shopId: removeProduct?.shopId,
                action: "remove_from_wishlist",
                country: location?.country || "Unknown",
                city: location?.city || "Unknown",
                device: deviceInfo || "Unknown Device",
              }).catch(error => {
              console.warn('Analytics tracking failed (non-critical):', error);
            });
          }
        }
      },
      addToCompare: (product) => {
        set((state) => {
          if (state.compare.find((item) => item.id === product.id))
            return state;
          return { compare: [...state.compare, product] };
        });
      },
      removeFromCompare: (id) => {
        set((state) => ({
          compare: state.compare.filter((item) => item.id !== id),
        }));
      },
      toggleSideCart: () => {
        set((state) => ({ showSideCart: !state.showSideCart }));
      },
      closeSideCart: () => {
        set({ showSideCart: false });
      },

      updateCartItemQuantity: async (id, quantity, user, location, deviceInfo, variantKey) => {
        if (!user?.id) return;

        // The server updates the line whose key is "" when no variant key is
        // sent, so the local match has to use that same key. Matching by
        // product id alone moved every line of that product while only the
        // option-less one changed on the server.
        const key = variantKey ?? "";
        const inLines = (item: Product) => isLine(item, id, key);

        const line = get().cart.find(inLines);
        if (!line) return;

        const previous = line.quantity ?? 1;
        const itemStock = line.stock ?? 0;
        // Same clamp as before: never below 1, never above a known stock.
        const next =
          quantity <= 0
            ? 1
            : itemStock > 0 && quantity > itemStock
              ? itemStock
              : quantity;
        if (next === previous) return;

        // This click is now the newest for the line. An answer that belongs to
        // an older click must not touch the line any more.
        const lineKey = `${id}::${key}`;
        const requestId = (quantityRequests.get(lineKey) ?? 0) + 1;
        quantityRequests.set(lineKey, requestId);
        const isNewestRequest = () => quantityRequests.get(lineKey) === requestId;

        // Shown at once, so the button feels like it worked...
        set((state) => ({
          cart: state.cart.map((item) =>
            inLines(item) ? { ...item, quantity: next } : item,
          ),
        }));

        set((state) => ({
          updatingQuantityIds: [...state.updatingQuantityIds, lineKey],
        }));
        try {
          await cartApi.updateCartItemQuantity(id, next, variantKey ?? "");
        } catch (error) {
          // A newer click already owns this line, so this failure says nothing
          // about the number on screen: rolling back now would put a value the
          // server never refused in place of the one it did accept.
          if (!isNewestRequest()) return;
          // ...but a number the server refused must not stay on screen: the
          // buyer would come back to the old one. Put the line back and say
          // what the server said.
          set((state) => ({
            cart: state.cart.map((item) =>
              inLines(item) ? { ...item, quantity: previous } : item,
            ),
          }));
          toast.error(
            errorMessage(error, 'This quantity could not be saved. Try again.'),
          );
          return;
        } finally {
          set((state) => ({
            updatingQuantityIds: state.updatingQuantityIds.filter((key) => key !== lineKey),
          }));
        }

        //send analytics event via API
        if (user?.id && location && deviceInfo) {
          trackEvent({
              userId: user?.id,
              productId: id,
              shopId: line.shopId,
              action: "update_cart_quantity",
              country: location?.country || "Unknown",
              city: location?.city || "Unknown",
              device: deviceInfo || "Unknown Device",
            });
        }
      },
      closeLoginPrompt: () => {
        set({ showLoginPrompt: { show: false, action: null } });
      },
      showChatLoginPrompt: () => {
        set({ showLoginPrompt: { show: true, action: "chat" } });
      },
      showPersonalizationPrompt: (type: "required" | "optional", product: any) => {
        set({ showPersonalizationModal: { show: true, type, product } });
      },
      closePersonalizationModal: () => {
        set({ showPersonalizationModal: { show: false, type: null, product: null } });
      },
      clearCart: () => {
        set({ cart: [] });
      },
      clearWishlist: () => {
        set({ wishlist: [] });
      },
      clearAllUserData: () => {
        set({ 
          cart: [], 
          wishlist: [], 
          compare: [],
          showSideCart: false,
          showLoginPrompt: { show: false, action: null },
          showPersonalizationModal: { show: false, type: null, product: null }
        });
      },
      clearSessionData: () => {
        // The cart is gone, so the tab has nothing left to fall back to.
        forgetCartOwnerThisTab();
        set({ 
          cart: [], 
          cartOwnerId: null,
          wishlist: [], 
          compare: [],
          showSideCart: false,
          showLoginPrompt: { show: false, action: null },
          showPersonalizationModal: { show: false, type: null, product: null }
        });
        
        
        if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
          try {
            localStorage.setItem('store-storage', JSON.stringify({
              state: {
                cart: [],
                wishlist: [], 
                compare: [],
                showSideCart: false,
                showLoginPrompt: { show: false, action: null },
                showPersonalizationModal: { show: false, type: null, product: null }
              },
              version: 0
            }));
          } catch (error) {
            console.error('Failed to persist store to localStorage:', error);
          }
        }
      },
      getAuthenticatedCart: (user: any) => {

        const state = get();
        return user?.id ? state.cart : [];
      },


      // A load the buyer cannot see the result of must not be silent: the caller
      // is told when it fails, so it can say so. It also must not overwrite a line
      // the buyer added while the request was in flight, so the answer is merged
      // into the local cart rather than replacing it.
      loadCartFromBackend: async (user: any) => {
        if (!user?.id) return;

        set({ isLoadingCart: true });
        try {
          const response = await cartApi.getCartItems();
          if (!response.success) {
            throw new Error("The cart request did not succeed");
          }
          set((state) => {
            const pending = new Set([
              ...state.addingToCartIds,
              ...state.updatingQuantityIds,
            ]);
            // A different buyer's lines are never merged into this one: a shared
            // browser whose previous session expired without a logout would
            // otherwise show the last buyer's cart to the next person.
            const otherBuyer = state.cartOwnerId !== null && state.cartOwnerId !== user.id;
            // This tab has now loaded this buyer's cart, which is what lets the floating button
            // fall back to the count on a failed session read without naming another buyer.
            rememberCartOwnerThisTab(user.id);
            return {
              cart: otherBuyer ? response.cart : mergeCartLines(state.cart, response.cart, pending),
              cartOwnerId: user.id,
            };
          });
        } catch (error) {
          console.error('Error loading cart from backend:', error);
          throw error;
        } finally {
          set({ isLoadingCart: false });
        }
      },


      loadWishlistFromBackend: async (user: any) => {
        if (!user?.id) return;

        set({ isLoadingWishlist: true });
        try {
          const response = await wishlistApi.getWishlistItems();
          if (!response.success) {
            throw new Error("The wishlist request did not succeed");
          }
          set((state) => ({ wishlist: mergeWishlist(state.wishlist, response.wishlist) }));
        } catch (error) {
          console.error('Error loading wishlist from backend:', error);
          throw error;
        } finally {
          set({ isLoadingWishlist: false });
        }
      },
    }),
    {
      name: "store-storage",
      // the open or closed state of the side cart is not worth saving, it made the drawer reopen on the next page
      partialize: (state) => {
        // Transient UI state: the drawer reopening on the next page, and a
        // request that was in flight when the tab closed leaving an id stuck.
        const { showSideCart, addingToCartIds, updatingQuantityIds, ...saved } = state;
        return saved;
      },
    }
  )
);
