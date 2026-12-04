"use client";

import { useQuery } from "@tanstack/react-query";
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import {
  PRICE_SLIDER_MAX,
  resolvePriceCeiling,
} from "apps/user-ui/src/configs/price-range";

// The highest price on sale right now, so the slider can reach it. Falls back to
// the default ceiling while loading and when nothing is listed.
export const usePriceCeiling = (): number => {
  const { data } = useQuery({
    queryKey: ["price-ceiling"],
    queryFn: async () => {
      const response = await axiosInstance.get("/product/api/price-ceiling");
      return response.data as { max?: number };
    },
    staleTime: 5 * 60 * 1000,
  });

  return resolvePriceCeiling(data?.max) || PRICE_SLIDER_MAX;
};
