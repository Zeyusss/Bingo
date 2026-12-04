import { useEffect } from "react";
import { useRouter } from "next/navigation";
import useSeller from "./useSeller";

const useRequireAuth = () => {
    const router = useRouter();
    const { seller, isLoading, isError } = useSeller();

    useEffect(() => {
        if (!isLoading && !seller && !isError) {
            router.replace("/login");
        }
    }, [seller, isLoading, isError, router]);

    return { seller, isLoading };
};

export default useRequireAuth;
