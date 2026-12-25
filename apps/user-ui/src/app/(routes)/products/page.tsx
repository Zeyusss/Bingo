"use client";
import { PRICE_SLIDER_MAX, rangeForCeiling } from "apps/user-ui/src/configs/price-range";
import { usePriceCeiling } from "apps/user-ui/src/hooks/usePriceCeiling";
import { useQuery } from "@tanstack/react-query";
import ProductCard from "apps/user-ui/src/shared/components/cards/product-card";
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, Suspense } from "react";

import { useSearchParams } from "next/navigation";
import Footer from "apps/user-ui/src/shared/components/homepage/Footer";
import FilterSidebar from "apps/user-ui/src/shared/components/filters/FilterSidebar";
import FilterButton from "apps/user-ui/src/shared/components/filters/FilterButton";
import ProductListAnimator from "apps/user-ui/src/shared/components/animations/ProductListAnimator";
import { sameFilters } from "apps/user-ui/src/utils/same-filters";
import { categoryHeadline } from "apps/user-ui/src/utils/category-headline";

const PageContent = () => {
  const router = useRouter();
  // The slider's top end is the most expensive thing actually on sale.
  const priceCeiling = usePriceCeiling();
  const [isProductLoading, setIsProductLoading] = useState(false);
  const [priceRange, setPriceRange] = useState([0, PRICE_SLIDER_MAX]);
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [selectedSizes, setSelectedSizes] = useState<string[]>([]);
  const [selectedColors, setSelectedColors] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [products, setProducts] = useState<any[]>([]);
  const [totalPages, setTotalPages] = useState(1);
  const [tempPriceRange, setTempPriceRange] = useState([0, PRICE_SLIDER_MAX]);
  const [selectedStatus, setSelectedStatus] = useState<string[]>([]);
  // "In stock only" is on unless the address turns it off. That is the search page's rule
  // (`filtersFromSearchParams`) and what `appendSearchFilters` writes into every URL this app
  // makes, so an address that omits it means in stock only rather than unknown. This page used to
  // drop the parameter entirely, which is why a link that turned it off narrowed one page and did
  // nothing on this one.
  const [inStockOnly, setInStockOnly] = useState(true);
  const [productSearch, setProductSearch] = useState("");
  const [debouncedProductSearch, setDebouncedProductSearch] = useState("");
  const [colorSearch, setColorSearch] = useState("");
  const [categorySearch, setCategorySearch] = useState("");
  const [colorsWithCount, setColorsWithCount] = useState<any[]>([]);
  const searchParams = useSearchParams();
  const [viewMode, setViewMode] = useState<"list" | "grid-3" | "grid-4">(
    "grid-4"
  );
  const [sortOption, setSortOption] = useState("newest");
  const [itemsToShow, setItemsToShow] = useState(12);
  const [totalResults, setTotalResults] = useState(0);
  const [isFilterSidebarOpen, setIsFilterSidebarOpen] = useState(false);

  const getHexCodeFromColorFilter = (colorName: string): string => {
    const colorData = colorsWithCount.find((color) => color.name === colorName);
    if (colorData && colorData.code) {
      return colorData.code;
    }

    if (colorName.startsWith("#")) {
      return colorName;
    }

    return colorName;
  };

  const fetchColorsWithCount = async () => {
    try {
      const response = await axiosInstance.get(
        "/product/api/colors-with-count"
      );
      if (response.data && response.data.colors) {
        setColorsWithCount(response.data.colors);
      }
    } catch (error: any) {
      console.error("Failed to fetch colors:", error.message);
    }
  };
  const filteredColors = colorsWithCount.filter((color: any) =>
    color.name.toLowerCase().includes(colorSearch.toLowerCase())
  );

  useEffect(() => {
    fetchColorsWithCount();
  }, []);

  const sizes = ["XS", "S", "M", "L", "XL", "XXL"];

  // What the filter state means, as one string. Two renders that would write the
  // same URL produce the same key, so the effect below does not re-arm on a
  // fresh array identity.
  const filterKey = [
    priceRange.join(","),
    selectedCategories.join(","),
    selectedColors.join(","),
    selectedSizes.join(","),
    selectedStatus.join(","),
    inStockOnly,
    page,
    sortOption,
    itemsToShow,
  ].join("|");

  const updateURL = () => {
    const params = new URLSearchParams();
    params.set("priceRange", priceRange.join(","));

    if (selectedCategories.length > 0) {
      const uniqueCategories = [...new Set(selectedCategories)].filter(
        (cat) => cat.trim().length > 0
      );
      params.set("categories", uniqueCategories.join(","));
    }

    if (selectedColors.length > 0) {
      const uniqueColors = [...new Set(selectedColors)];

      const hexColors = uniqueColors.map((color) =>
        getHexCodeFromColorFilter(color)
      );
      params.set("colors", hexColors.join(","));
    }

    if (selectedSizes.length > 0) {
      const uniqueSizes = [...new Set(selectedSizes)];
      params.set("sizes", uniqueSizes.join(","));
    }

    if (selectedStatus.length > 0) {
      const uniqueStatus = [...new Set(selectedStatus)];
      params.set("status", uniqueStatus.join(","));
    }

    // Only the departure is written, the way categories and status are: an address that says
    // nothing about stock means in stock only, so writing the default would rewrite every bare
    // /products visit's URL for a state it already had.
    if (!inStockOnly) params.set("inStock", "false");

    params.set("page", page.toString());
    // Row 287, hardened after /products threw "Maximum update depth exceeded"
    // in CI: the write is a no-op when the URL already says what it would say.
    //
    // The comparison is by value and ignores order, because a string comparison
    // of two freshly built URLs is only a fixed-point test if Next lands on a
    // byte-identical query - and it does not have to. `page=1&priceRange=0,10000`
    // and `priceRange=0,10000&page=1` are the same filters and two different
    // strings, so the old guard replaced the URL, the replace re-rendered the
    // page, the effect re-armed on the next array identity, and the guard kept
    // saying yes. Comparing what each side means rather than how it is spelled
    // is what makes this a fixed point.
    if (sameFilters(params, searchParams)) return;
    router.replace(`/products?${params.toString()}`);
  };

  const fetchFilteredProducts = async () => {
    setIsProductLoading(true);
    try {
      const query = new URLSearchParams();
      query.set("priceRange", priceRange.join(","));

      if (selectedCategories.length > 0) {
        query.set("categories", selectedCategories.join(","));
      }

      if (selectedColors.length > 0) {
        const hexColors = selectedColors.map((color) =>
          getHexCodeFromColorFilter(color)
        );
        query.set("colors", hexColors.join(","));
      }
      if (selectedSizes?.length > 0)
        query.set("sizes", selectedSizes.join(","));
      if (selectedStatus.length > 0)
        query.set("status", selectedStatus.join(","));
      // The parameter the search page has sent to `search-advanced` since #2701. Sent on every
      // request rather than only when it is off: the endpoint reads only "true", so a request
      // that omits it is asking for out-of-stock items to be included.
      query.set("inStock", String(inStockOnly));
      query.set("page", page.toString());
      query.set("limit", String(itemsToShow));
      if (sortOption) query.set("sort", sortOption);
      if (debouncedProductSearch) query.set("search", debouncedProductSearch);

      const apiUrl = `/product/api/get-filtered-products?${query.toString()}`;

      const res = await axiosInstance.get(apiUrl);
      setProducts(res.data.products);
      setTotalPages(res.data.pagination.totalPages);
      setTotalResults(
        res.data?.pagination?.total || res.data?.products?.length || 0
      );
    } catch (error) {
      console.error("Failed to fetch filtered products", error);
    } finally {
      setIsProductLoading(false);
    }
  };

  const [isInitialized, setIsInitialized] = useState(false);

  // The first render can only guess the ceiling. Once the catalogue answers,
  // move a range the buyer has not touched onto it, so the top thumb reaches the
  // most expensive product instead of sitting on a number nothing reaches.
  useEffect(() => {
    // rangeForCeiling hands back the array it was given when the ceiling says
    // nothing new: an equal-but-new array is a new identity, and the effect that
    // writes the URL depends on the identity (row 287).
    setPriceRange((current) => rangeForCeiling(current, priceCeiling));
    setTempPriceRange((current) => rangeForCeiling(current, priceCeiling));
  }, [priceCeiling]);

  useEffect(() => {
    const categoriesParam = searchParams.get("categories");
    const priceRangeParam = searchParams.get("priceRange");
    const colorsParam = searchParams.get("colors");
    const sizesParam = searchParams.get("sizes");
    const pageParam = searchParams.get("page");
    const statusParam = searchParams.get("status");
    const inStockParam = searchParams.get("inStock");


    if (categoriesParam) {
      const categories = [
        ...new Set(
          categoriesParam
            .split(",")
            .map((cat) => decodeURIComponent(cat.trim()))
            .filter((cat) => cat.length > 0)
        ),
      ];

      setSelectedCategories(categories);
    }

    // Initialize price range
    if (priceRangeParam) {
      const range = priceRangeParam.split(",").map(Number);
      if (range.length === 2 && !isNaN(range[0]) && !isNaN(range[1])) {
        setPriceRange(range);
        setTempPriceRange(range);
      }
    }

    // Initialize colors
    if (colorsParam) {
      const colors = [
        ...new Set(colorsParam.split(",").filter((color) => color.trim())),
      ];
      setSelectedColors(colors);
    }

    // Initialize sizes
    if (sizesParam) {
      const sizes = [
        ...new Set(sizesParam.split(",").filter((size) => size.trim())),
      ];
      setSelectedSizes(sizes);
    }

    // Initialize status
    if (statusParam) {
      const statuses = [
        ...new Set(statusParam.split(",").filter((status) => status.trim())),
      ];
      setSelectedStatus(statuses);
    }

    // Initialize the stock narrowing. Absent means in stock only: the same address means the same
    // thing on the search page, and that is the contract this page was missing.
    setInStockOnly(inStockParam !== "false");

    // Initialize page
    if (pageParam) {
      const pageNum = parseInt(pageParam);
      if (!isNaN(pageNum) && pageNum > 0) {
        setPage(pageNum);
      }
    }

    const fetchWithUrlParams = () => {
      const query = new URLSearchParams();

      if (categoriesParam) {
        query.set("categories", categoriesParam);
      }
      if (priceRangeParam) {
        query.set("priceRange", priceRangeParam);
      } else {
        query.set("priceRange", [0, priceCeiling].join(","));
      }
      if (colorsParam) {
        query.set("colors", colorsParam);
      }
      if (sizesParam) {
        query.set("sizes", sizesParam);
      }
      if (statusParam) {
        query.set("status", statusParam);
      }
      query.set("inStock", String(inStockParam !== "false"));
      if (pageParam) {
        query.set("page", pageParam);
      } else {
        query.set("page", "1");
      }

      query.set("limit", String(itemsToShow));
      query.set("sort", sortOption);

      const apiUrl = `/product/api/get-filtered-products?${query.toString()}`;

      setIsProductLoading(true);
      axiosInstance
        .get(apiUrl)
        .then((res) => {
          setProducts(res.data.products);
          setTotalPages(res.data.pagination.totalPages);
          setTotalResults(
            res.data?.pagination?.total || res.data?.products?.length || 0
          );
          setIsInitialized(true);
        })
        .catch((error) => {
          console.error("Failed to fetch initial products", error);
          setIsInitialized(true);
        })
        .finally(() => {
          setIsProductLoading(false);
        });
    };

    fetchWithUrlParams();
  }, []);

  useEffect(() => {
    if (!isInitialized) {
      return;
    }

    updateURL();
    fetchFilteredProducts();
    // Keyed by value, not by identity: these are arrays, and a re-render that
    // hands back an equal-but-new one re-armed this effect for nothing. The
    // effect reads the current arrays through the closure, so a key that only
    // moves when the contents move is the whole fix.
    //
    // That is the rule for any effect armed on an array: the key belongs on the
    // contents, not on the reference. Where a route also writes a query string
    // from the same state it needs the value comparison on that write as well,
    // because the two protections cover different things - one stops the effect
    // re-arming on an equal array, the other stops the URL being rewritten with
    // a string that did not change - and neither substitutes for the other.
  }, [filterKey]);

  useEffect(() => {
    const handler = setTimeout(
      () => setDebouncedProductSearch(productSearch),
      300
    );
    return () => clearTimeout(handler);
  }, [productSearch]);

  useEffect(() => {
    if (debouncedProductSearch !== productSearch) return;
    if (!isInitialized) return;

    fetchFilteredProducts();
  }, [debouncedProductSearch]);

  // The list the API returned, in the order the API sorted it. Re-sorting or
  // title-filtering here only ever touched the rows of the current page, so a
  // buyer sorting by price got the cheapest of twelve arbitrary products.
  const displayedProducts = products;

  const { data, isLoading } = useQuery({
    queryKey: ["categories"],
    queryFn: async () => {
      const res = await axiosInstance.get("/product/api/get-categories");
      return res.data;
    },
    staleTime: 1000 * 60 * 30,
  });

  // filter categories
  const filteredCategories =
    data?.categories?.filter((category: string) =>
      category.toLowerCase().includes(categorySearch.toLowerCase())
    ) || [];

  const toggleCategory = (label: string) => {
    setSelectedCategories((prev) => {
      const cleanLabel = label.trim();
      if (prev.includes(cleanLabel)) {
        return prev.filter((cat) => cat !== cleanLabel);
      } else {
        const newCategories = [...prev, cleanLabel];
        return [...new Set(newCategories)];
      }
    });
    setPage(1);
  };

  const toggleColor = (colorCode: string) => {
    setSelectedColors((prev) => {
      if (prev.includes(colorCode)) {
        return prev.filter((c) => c !== colorCode);
      } else {
        const newColors = [...prev, colorCode];
        return [...new Set(newColors)];
      }
    });
    setPage(1);
  };

  const toggleSize = (size: string) => {
    setSelectedSizes((prev) => {
      if (prev.includes(size)) {
        return prev.filter((s) => s !== size);
      } else {
        const newSizes = [...prev, size];
        return [...new Set(newSizes)];
      }
    });
    setPage(1);
  };

  const toggleStatus = (status: string) => {
    setSelectedStatus((prev) => {
      if (prev.includes(status)) {
        return prev.filter((s) => s !== status);
      } else {
        const newStatus = [...prev, status];
        return [...new Set(newStatus)];
      }
    });
    setPage(1);
  };

  // The hero's words come from the same list the drawer is built from, so a filtered page names the
  // category a buyer tapped instead of printing the slug the link carried.
  const hero = categoryHeadline(selectedCategories);

  return (
    <div>
      <div className="relative h-[320px] md:h-[420px] overflow-hidden bg-gradient-to-r from-gray-100 to-gray-200">
        <div
          className="absolute inset-0 bg-center bg-cover"
          style={{
            backgroundImage: "url('/assets/all-product/all-products-bg.webp')",
          }}
        />

        <div className="absolute inset-0 bg-black/30" />


        <div className="absolute inset-0 opacity-10 pointer-events-none z-[5]">
          <div
            className="h-full w-full bg-repeat"
            style={{
              backgroundImage: `url("data:image/svg+xml,%3Csvg width='60' height='60' viewBox='0 0 60 60' xmlns='http://www.w3.org/2000/svg'%3E%3Cg fill='none' fill-rule='evenodd'%3E%3Cg fill='%23000000' fill-opacity='0.1'%3E%3Ccircle cx='30' cy='30' r='2'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E")`,
            }}
          />
        </div>

        <div className="absolute inset-0 flex flex-col items-center justify-center text-white text-center px-4">
          <div className="text-center text-white px-4">
            <h1
              className={`font-bold mb-4 ${hero.summarisesSet ? "text-4xl" : "text-5xl"}`}
            >
              {hero.heading}
            </h1>
            <p className="text-lg mb-6">From verified shops across Bingo</p>
            <nav className="text-sm">
              {/* Both crumb anchors carry the ring, not only the new one: Home was already an
                  anchor here with the same invisible focus, and two links in one line of text
                  behaving differently is what reads as a bug. Painted outside the box, so the
                  hero's clearance does not change. */}
              <Link
                href="/"
                className="hover:underline opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
              >
                Home
              </Link>
              <span className="mx-2 opacity-60">/</span>
              {/* The unfiltered listing stays a link on a filtered page: without it the only way
                  out of the filter was the drawer, so the hero told the buyer where they were and
                  gave them no way back. */}
              {hero.crumbTail ? (
                <>
                  <Link
                    href="/products"
                    className="hover:underline opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
                  >
                    All Products
                  </Link>
                  <span className="mx-2 opacity-60">/</span>
                  <span className="font-medium">{hero.crumbTail}</span>
                </>
              ) : (
                <span className="font-medium">All Products</span>
              )}
            </nav>
          </div>
        </div>
      </div>

      <div className="w-full pb-10">
        <div className="w-[95%] m-auto pt-8">
          <FilterSidebar
            isOpen={isFilterSidebarOpen}
            onClose={() => setIsFilterSidebarOpen(false)}
            productSearch={productSearch}
            setProductSearch={setProductSearch}
            tempPriceRange={tempPriceRange}
            setTempPriceRange={setTempPriceRange}
            priceRange={priceRange}
            setPriceRange={setPriceRange}
            priceCeiling={priceCeiling}
            setPage={setPage}
            categorySearch={categorySearch}
            setCategorySearch={setCategorySearch}
            filteredCategories={filteredCategories}
            selectedCategories={selectedCategories}
            toggleCategory={toggleCategory}
            isLoading={isLoading}
            colorSearch={colorSearch}
            setColorSearch={setColorSearch}
            filteredColors={filteredColors}
            selectedColors={selectedColors}
            toggleColor={toggleColor}
            sizes={sizes}
            selectedSizes={selectedSizes}
            toggleSize={toggleSize}
            selectedStatus={selectedStatus}
            toggleStatus={toggleStatus}
          />

          <div className="w-full flex flex-col lg:flex-row gap-8">
            <div className="flex-1 px-2 lg:px-3">
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
                <div className="flex items-center gap-4">
                  <FilterButton
                    onClick={() => setIsFilterSidebarOpen(true)}
                    activeFiltersCount={
                      selectedCategories.length +
                      selectedColors.length +
                      selectedSizes.length +
                      selectedStatus.length +
                      (inStockOnly ? 0 : 1) +
                      (priceRange[0] !== 0 || priceRange[1] !== priceCeiling ? 1 : 0) +
                      (productSearch ? 1 : 0)
                    }
                  />
                  <div className="text-sm text-gray-700">
                    {isProductLoading ? (
                      <p>Loading products...</p>
                    ) : products.length > 0 ? (
                      <p>
                        Showing {(page - 1) * itemsToShow + 1}–
                        {Math.min(
                          page * itemsToShow,
                          totalResults || products.length
                        )}{" "}
                        of {totalResults || products.length} results
                      </p>
                    ) : (
                      <p>No products found</p>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-4 flex-wrap justify-end">
                  <div className="flex items-center gap-1">
                    <span className="font-semibold">Show :</span>
                    {[9, 12, 18, 24].map((count) => (
                      <button
                        key={count}
                        onClick={() => {
                          setItemsToShow(count);
                          setPage(1);
                        }}
                        className={`text-sm ${
                          count === itemsToShow
                            ? "text-black font-semibold"
                            : "text-gray-500"
                        } hover:underline`}
                      >
                        {count}
                      </button>
                    ))}
                  </div>


                  <div className="flex items-center gap-2 text-gray-400">
                    <button
                      onClick={() => setViewMode("list")}
                      className={viewMode === "list" ? "text-black" : ""}
                      title="List View"
                    >
                      <svg width="20" height="20" fill="currentColor">
                        <rect x="3" y="4" width="14" height="2" rx="1" />
                        <rect x="3" y="9" width="14" height="2" rx="1" />
                        <rect x="3" y="14" width="14" height="2" rx="1" />
                      </svg>
                    </button>
                    <button
                      onClick={() => setViewMode("grid-3")}
                      className={viewMode === "grid-3" ? "text-black" : ""}
                      title="3x3 Grid"
                    >
                      <svg width="20" height="20" fill="currentColor">
                        {[5, 10, 15].map((y) =>
                          [5, 10, 15].map((x) => (
                            <circle key={`${x}-${y}`} cx={x} cy={y} r="1.8" />
                          ))
                        )}
                      </svg>
                    </button>
                    <button
                      onClick={() => setViewMode("grid-4")}
                      className={viewMode === "grid-4" ? "text-black" : ""}
                      title="4x4 Grid"
                    >
                      <svg width="20" height="20" fill="currentColor">
                        {[4, 8, 12, 16].map((y) =>
                          [4, 8, 12, 16].map((x) => (
                            <circle key={`${x}-${y}`} cx={x} cy={y} r="1.5" />
                          ))
                        )}
                      </svg>
                    </button>
                  </div>


                  <div className="relative">
                    <select
                      className="pl-4 pr-8 py-1 rounded-full border text-sm appearance-none cursor-pointer bg-white shadow-sm"
                      defaultValue="average"
                      onChange={(e) => {
                        const selectedSort = e.target.value;
                        setSortOption(selectedSort);
                        setPage(1);
                      }}
                    >
                      <option value="average">Sort by average rating</option>
                      <option value="newest">Sort by newest</option>
                      <option value="price-low">
                        Sort by price: low to high
                      </option>
                      <option value="price-high">
                        Sort by price: high to low
                      </option>
                    </select>
                    <div className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-gray-400">
                      ▼
                    </div>
                  </div>
                </div>
              </div>

              {/* The chip the search page has had since #2701, in the same words and the same
                  classes. A link that says ?inStock=false is a filter the buyer set, and this page
                  used to drop it and render nothing that said so - the list on screen was the only
                  trace, and it was the same list either way. */}
              {inStockOnly === false && (
                <div className="flex flex-wrap gap-2 mb-6">
                  <span className="inline-flex items-center px-3 py-1 rounded-full text-sm bg-blue-100 text-blue-800">
                    In stock only: off
                    <button
                      onClick={() => {
                        setInStockOnly(true);
                        setPage(1);
                      }}
                      className="ml-2 text-blue-600 hover:text-blue-800"
                    >
                      ×
                    </button>
                  </span>
                </div>
              )}

              {isProductLoading ? (
                <div
                  className={`grid gap-4 ${
                    viewMode === "grid-3"
                      ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3"
                      : viewMode === "grid-4"
                      ? "grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4"
                      : "grid-cols-1"
                  }`}
                >
                  {Array.from({
                    length:
                      viewMode === "grid-3"
                        ? 9
                        : viewMode === "grid-4"
                        ? 16
                        : 10,
                  }).map((_, index) => (
                    <div
                      key={index}
                      className="h-[250px] bg-gray-300 animate-pulse rounded-xl"
                    ></div>
                  ))}
                </div>
              ) : displayedProducts.length === 0 ? (
                <p>No Products Found!</p>
              ) : viewMode === "list" ? (
                <ProductListAnimator
                  className="space-y-4"
                  listKey={`products-list-${selectedCategories.join(',')}-${selectedColors.join(',')}-${selectedSizes.join(',')}-${page}-${sortOption}`}
                  layout="flex"
                  staggerDelay={0.06}
                  animationDuration={0.35}
                >
                  {displayedProducts.map((product: any) => (
                    <ProductCard
                      key={product.id}
                      product={product}
                      isEvent={!!product.starting_date}
                      view="list"
                    />
                  ))}
                </ProductListAnimator>
              ) : (
                <ProductListAnimator
                  className={`grid gap-4 ${
                    viewMode === "grid-3"
                      ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3"
                      : "grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4"
                  }`}
                  listKey={`products-grid-${viewMode}-${selectedCategories.join(',')}-${selectedColors.join(',')}-${selectedSizes.join(',')}-${page}-${sortOption}`}
                  layout="grid"
                  staggerDelay={0.08}
                  animationDuration={0.4}
                >
                  {displayedProducts.map((product: any) => (
                    <ProductCard
                      key={product.id}
                      product={product}
                      isEvent={!!product.starting_date}
                    />
                  ))}
                </ProductListAnimator>
              )}


              {totalPages > 1 && (
                <div className="flex justify-center mt-8 gap-2">
                  {Array.from({ length: totalPages }).map((_, i) => (
                    <button
                      key={i + 1}
                      onClick={() => setPage(i + 1)}
                      className={`px-3 py-1 !rounded border border-gray-200 text-sm ${
                        page === i + 1
                          ? "bg-blue-600 text-white"
                          : "bg-white text-black"
                      }`}
                    >
                      {i + 1}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
      <Footer />
    </div>
  );
};

export default function Page() {
  return (
    <Suspense
      fallback={
        <div className="flex justify-center items-center min-h-[60vh]">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
        </div>
      }
    >
      <PageContent />
    </Suspense>
  );
}
