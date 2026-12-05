import { useEffect } from "react";
import { useRouter } from "next/navigation";
import useUser from "./useUser";

// Sends a signed-in visitor away from a page that only makes sense signed out.
// `enabled` exists for the login page: once the login mutation succeeds the user
// query is refetched, and this would otherwise replace the route to /profile
// after the login page has already navigated home, so the last navigation wins
// and the buyer lands on /profile instead of the shop.
const useRedirectIfAuthenticated = (enabled: boolean = true) => {
    const router = useRouter();
    const { user, isLoading } = useUser();

    useEffect(() => {
        if (!enabled) return;
        if (!isLoading && user) {
            router.replace("/profile");
        }
    }, [enabled, user, isLoading, router]);

    return { user, isLoading };
};

export default useRedirectIfAuthenticated;
