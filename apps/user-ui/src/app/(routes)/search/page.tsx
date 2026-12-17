'use client';
import {
  appendSearchFilters,
  countFiltersApplied,
  countFiltersDiffering,
  filtersDifferFromDefaults,
  filtersFromSearchParams,
} from "apps/user-ui/src/utils/search-params";

import React, { useState, useEffect, useMemo, useRef, Suspense } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { Grid, List, Filter } from 'lucide-react';
import AdvancedSearchBar from '../../../shared/components/search/AdvancedSearchBar';
import SearchFiltersModal from '../../../shared/components/search/SearchFiltersModal';
import ProductCard from '../../../shared/components/cards/product-card';
import ProductListAnimator from '../../../shared/components/animations/ProductListAnimator';
import axiosInstance from '../../../utils/axiosInstance';

interface SearchResult {
  id: string;
  title: string;
  slug: string;
  sale_price: number;
  regular_price: number;
  images: { url: string }[];
  Shop: {
    id: string;
    name: string;
    avatar: string;
  };
  ratings: number;
  stock: number;
  category: string;
  tags: string[];
}

interface SearchResponse {
  success: boolean;
  products: SearchResult[];
  pagination: {
    currentPage: number;
    totalPages: number;
    totalResults: number;
    hasNext: boolean;
    hasPrev: boolean;
    truncated?: boolean;
    truncatedTo?: number;
  };
  filters: any;
}

import type { SearchFilters } from "apps/user-ui/src/utils/search-params";

const SearchPage: React.FC = () => {
  const searchParams = useSearchParams();
  const router = useRouter();
  
  const [results, setResults] = useState<SearchResult[]>([]);
  const [pagination, setPagination] = useState<SearchResponse["pagination"]>({
    currentPage: 1,
    totalPages: 1,
    totalResults: 0,
    hasNext: false,
    hasPrev: false
  });
  const [loading, setLoading] = useState(false);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [showFilters, setShowFilters] = useState(false);
  // The control that opens the sheet, held here because the sheet cannot see it: a tap does not focus
  // a button, so a capture from focus is empty on a phone.
  const filtersTriggerRef = useRef<HTMLButtonElement | null>(null);
  // The address is the source of truth. Every writer - the header door, this page's own bar, a chip's
  // x, the sort select, Apply - pushes a URL, and the search is what happens when that URL changes.
  // The page used to keep its own copy in state that some handlers updated and others did not: the
  // header's Apply pushed a correct URL, the page never learned about it, and the grid stayed
  // unfiltered under an address that claimed the filter.
  const address = searchParams.toString();
  const filters = useMemo(() => filtersFromSearchParams(searchParams), [address]);
  const query = searchParams.get('q') || '';
  const currentPage = parseInt(searchParams.get('page') || '1');

  // What the drawer is editing, and the one piece of filter state the page still owns. A drawer needs
  // a draft: a price typed into it must not navigate on every keystroke, which is what it used to do
  // because it edited the searched state directly. Seeded from the address each time it opens, so it
  // opens on what the buyer is looking at rather than on defaults.
  const [draftFilters, setDraftFilters] = useState<SearchFilters>(filters);

  useEffect(() => {
    // The page searches on arrival, always. With nothing chosen that is the first page of active
    // products - `searchAdvanced` builds its where from the active status and shop visibility - which
    // is what /search is for: the heading says Browse Products and the body lists them.
    //
    // This was written as a guard: `query || any filter truthy and not 'relevance'`. `inStock`
    // defaults to true and is written into every URL this app makes, so the guard was always true -
    // and a guard that always passes is worse than none, because it reads as a rule and the next
    // person edits around it. The condition is gone rather than corrected: the bar's question (is a
    // filter-only change worth a navigation) is a different question, and it is answered in the bar
    // by `hasChosenFilter`. The page's answer is that a visitor with no filters still wants products.
    void performSearch();
  }, [address]);

  const performSearch = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (query) params.set('query', query);
      params.set('page', currentPage.toString());
      params.set('limit', '20');

      appendSearchFilters(params, filters);

      const response = await axiosInstance.get(`/product/api/search-advanced?${params.toString()}`);
      const data: SearchResponse = response.data;

      if (data.success) {
        setResults(data.products);
        setPagination(data.pagination);
      }
    } catch (error) {
      console.error('Search failed:', error);
      setResults([]);
      setPagination({
        currentPage: 1,
        totalPages: 1,
        totalResults: 0,
        hasNext: false,
        hasPrev: false
      });
    } finally {
      setLoading(false);
    }
  };

  // The one writer. A search is a URL, and the effect above is what turns a URL into a request, so no
  // handler has to remember to call the search as well as move the address - which is how the header's
  // Apply came to move the address and nothing else.
  const pushSearch = (nextFilters: SearchFilters, nextQuery: string = query) => {
    const params = new URLSearchParams();
    if (nextQuery.trim()) params.set('q', nextQuery);
    params.set('page', '1');
    appendSearchFilters(params, nextFilters);
    router.push(`/search?${params.toString()}`);
  };

  const handleSearch = (searchQuery: string, searchFilters?: any) => {
    pushSearch(searchFilters || filters, searchQuery);
  };

  // A chip's x and the sort select are choices the buyer made and can see; they go straight to the
  // address. The drawer is the one surface with a draft, because it is the one where the buyer edits
  // several fields before saying so.
  const handleFiltersChange = (newFilters: SearchFilters) => {
    pushSearch(newFilters);
  };

  const handleApplyFilters = () => {
    setShowFilters(false);
    // Nothing changed since the address was last written is nothing to do: Apply closes the drawer and
    // the search on screen stays as it is. What it is measured against is the address, which is what
    // the buyer is looking at - the page used to compare against a snapshot of its own state and
    // navigate anyway when a query was present.
    if (!filtersDifferFromDefaults(draftFilters, filters)) return;
    pushSearch(draftFilters);
  };

  const handlePageChange = (page: number) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('page', page.toString());
    router.push(`/search?${params.toString()}`);
  };

  const handleSortChange = (sortBy: string) => {
    pushSearch({ ...filters, sortBy });
  };

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="mb-8">
          <AdvancedSearchBar
            placeholder="Search for handmade products..."
            onSearch={handleSearch}
            className="max-w-4xl"
          />
        </div>

        <div className="bg-white rounded-lg shadow-sm p-6 mb-6">
          <div className="flex flex-col mb-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h1 className="text-2xl font-bold text-gray-900">
                {query ? `Search Results for "${query}"` : 'Browse Products'}
              </h1>
              <p className="text-gray-600">
                {loading ? 'Searching...' : `${pagination.totalResults} products found`}
                {!loading && pagination.truncated && (
                  <span className="block text-xs text-gray-500">
                    Showing the best {pagination.truncatedTo} matches - narrow the search for more precise results.
                  </span>
                )}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
              <div className="flex items-center border border-gray-300 rounded-md">
                <button
                  onClick={() => setViewMode('grid')}
                  className={`p-2 ${viewMode === 'grid' ? 'bg-blue-100 text-blue-600' : 'text-gray-500'}`}
                >
                  <Grid size={20} />
                </button>
                <button
                  onClick={() => setViewMode('list')}
                  className={`p-2 ${viewMode === 'list' ? 'bg-blue-100 text-blue-600' : 'text-gray-500'}`}
                >
                  <List size={20} />
                </button>
              </div>

              <select
                value={filters.sortBy}
                onChange={(e) => handleSortChange(e.target.value)}
                className="px-4 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                <option value="relevance">Most Relevant</option>
                <option value="newest">Newest First</option>
                <option value="price_low">Price: Low to High</option>
                <option value="price_high">Price: High to Low</option>
                <option value="popular">Most Popular</option>
                <option value="rating">Highest Rated</option>
              </select>

              <button
                ref={filtersTriggerRef}
                // The same name as the shared toolbar button: a measurement that waits on the text
                // "Filters" is satisfied by the header funnel whether or not this control exists.
                data-testid="page-filters-button"
                onClick={() => {
                  // Open on the address: the drawer shows the search the buyer is looking at, not the
                  // defaults it happened to mount with.
                  setDraftFilters(filters);
                  setShowFilters(true);
                }}
                className="flex items-center space-x-2 px-4 py-2 border border-gray-300 rounded-md hover:bg-gray-50 transition-colors"
              >
                <Filter size={20} />
                <span>Filters</span>
                {/* The pill is about the search on screen, so it asks the same question the chips row
                    does. Its own predicate counted no boolean at all - `v !== true` skipped the untick
                    - so the button could show nothing active while the drawer it opened said 1. */}
                {countFiltersApplied(filters) > 0 && (
                  <span className="bg-blue-100 text-blue-800 text-xs font-medium px-2 py-1 rounded-full">
                    Active
                  </span>
                )}
              </button>
            </div>
          </div>

          {countFiltersApplied(filters) > 0 && (
            <div className="flex flex-wrap gap-2">
              {filters.categories && (
                <span className="inline-flex items-center px-3 py-1 rounded-full text-sm bg-blue-100 text-blue-800">
                  Category: {filters.categories}
                  <button
                    onClick={() => handleFiltersChange({ ...filters, categories: '' })}
                    className="ml-2 text-blue-600 hover:text-blue-800"
                  >
                    ×
                  </button>
                </span>
              )}
              {filters.brand && (
                <span className="inline-flex items-center px-3 py-1 rounded-full text-sm bg-blue-100 text-blue-800">
                  Brand: {filters.brand}
                  <button
                    onClick={() => handleFiltersChange({ ...filters, brand: '' })}
                    className="ml-2 text-blue-600 hover:text-blue-800"
                  >
                    ×
                  </button>
                </span>
              )}
              {(filters.minPrice || filters.maxPrice) && (
                <span className="inline-flex items-center px-3 py-1 rounded-full text-sm bg-blue-100 text-blue-800">
                  Price: ${filters.minPrice || '0'} - ${filters.maxPrice || '∞'}
                  <button
                    onClick={() => handleFiltersChange({ ...filters, minPrice: '', maxPrice: '' })}
                    className="ml-2 text-blue-600 hover:text-blue-800"
                  >
                    ×
                  </button>
                </span>
              )}
              {filters.inStock === false && (
                // The chip the row never had: an untick is a filter the buyer set, and the only way
                // to see it on this row is a chip that names it and takes it back.
                <span className="inline-flex items-center px-3 py-1 rounded-full text-sm bg-blue-100 text-blue-800">
                  In stock only: off
                  <button
                    onClick={() => handleFiltersChange({ ...filters, inStock: true })}
                    className="ml-2 text-blue-600 hover:text-blue-800"
                  >
                    ×
                  </button>
                </span>
              )}
              {filters.tags.length > 0 && (
                <span className="inline-flex items-center px-3 py-1 rounded-full text-sm bg-blue-100 text-blue-800">
                  Tags: {filters.tags.join(', ')}
                  <button
                    onClick={() => handleFiltersChange({ ...filters, tags: [] })}
                    className="ml-2 text-blue-600 hover:text-blue-800"
                  >
                    ×
                  </button>
                </span>
              )}
            </div>
          )}
        </div>
        {loading ? (
          <div className="bg-white rounded-lg shadow-sm p-12">
            <div className="flex items-center justify-center">
              <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
              <span className="ml-4 text-gray-600">Searching products...</span>
            </div>
          </div>
        ) : results.length > 0 ? (
          <>
            <ProductListAnimator
              className={`grid gap-6 ${
                viewMode === 'grid' 
                  ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4' 
                  : 'grid-cols-1'
              }`}
              listKey={`search-${query}-${viewMode}-${currentPage}`}
              staggerDelay={0.08}
              animationDuration={0.4}
              layout={viewMode === 'grid' ? 'grid' : 'flex'}
            >
              {results.map((product) => (
                <ProductCard
                  key={product.id}
                  product={product}
                  view={viewMode}
                />
              ))}
            </ProductListAnimator>

            {pagination.totalPages > 1 && (
              <div className="bg-white rounded-lg shadow-sm p-6 mt-8">
                <div className="flex items-center justify-between">
                  <div className="text-sm text-gray-700">
                    Showing page {pagination.currentPage} of {pagination.totalPages}
                  </div>
                  <div className="flex items-center space-x-2">
                    <button
                      onClick={() => handlePageChange(pagination.currentPage - 1)}
                      disabled={!pagination.hasPrev}
                      className="px-4 py-2 border border-gray-300 rounded-md disabled:opacity-50 disabled:cursor-not-allowed hover:bg-gray-50"
                    >
                      Previous
                    </button>
                    
                    {Array.from({ length: Math.min(5, pagination.totalPages) }, (_, i) => {
                      const page = i + 1;
                      return (
                        <button
                          key={page}
                          onClick={() => handlePageChange(page)}
                          className={`px-4 py-2 border rounded-md ${
                            page === pagination.currentPage
                              ? 'bg-blue-600 text-white border-blue-600'
                              : 'border-gray-300 hover:bg-gray-50'
                          }`}
                        >
                          {page}
                        </button>
                      );
                    })}
                    
                    <button
                      onClick={() => handlePageChange(pagination.currentPage + 1)}
                      disabled={!pagination.hasNext}
                      className="px-4 py-2 border border-gray-300 rounded-md disabled:opacity-50 disabled:cursor-not-allowed hover:bg-gray-50"
                    >
                      Next
                    </button>
                  </div>
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="bg-white rounded-lg shadow-sm p-12 text-center">
            <div className="w-24 h-24 bg-gray-200 rounded-full flex items-center justify-center mx-auto mb-4">
              <Filter size={32} className="text-gray-400" />
            </div>
            <h3 className="text-xl font-medium text-gray-900 mb-2">No products found</h3>
            <p className="text-gray-600 mb-6">
              {query 
                ? `No products match your search for "${query}". Try adjusting your filters or search terms.`
                : 'No products match your current filters. Try adjusting your criteria.'
              }
            </p>
            <button
              onClick={() => {
                router.push('/search');
              }}
              className="px-6 py-3 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors"
            >
              Clear All Filters
            </button>
          </div>
        )}
      </div>
      <SearchFiltersModal
        isOpen={showFilters}
        onClose={() => setShowFilters(false)}
        filters={draftFilters}
        onFiltersChange={setDraftFilters}
        onApplyFilters={handleApplyFilters}
        activeCount={countFiltersDiffering(draftFilters, filters)}
        openerRef={filtersTriggerRef}
      />
    </div>
  );
};

export default function SearchPageWrapper() {
  return (
    <Suspense
      fallback={
        <div className="flex justify-center items-center min-h-[60vh]">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
        </div>
      }
    >
      <SearchPage />
    </Suspense>
  );
}
