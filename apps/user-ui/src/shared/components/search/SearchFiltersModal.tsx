'use client';

import React, { useState, useEffect, useRef } from 'react';
import { X, Filter, ChevronDown, ChevronUp } from 'lucide-react';
import axiosInstance from '../../../utils/axiosInstance';
import { formatEgp } from "@packages/utils/currency";
import { lockBodyScroll } from "@packages/utils/body-scroll-lock";
import { LAYER } from "@packages/utils/layers";
import { useEscapeToClose } from "apps/user-ui/src/hooks/useEscapeToClose";
import {
  copyDefaultSearchFilters,
} from "../../../utils/search-params";

interface FilterOption {
  name: string;
  value: string;
  count?: number;
}

interface Brand {
  id: string;
  name: string;
  productCount: number;
}

interface Tag {
  name: string;
  count: number;
}

interface PriceRange {
  min: number;
  max: number;
  average: number;
}

interface SortOption {
  value: string;
  label: string;
}

interface FilterData {
  categories: FilterOption[];
  brands: Brand[];
  priceRange: PriceRange;
  tags: Tag[];
  sortOptions: SortOption[];
}

interface SearchFiltersModalProps {
  isOpen: boolean;
  onClose: () => void;
  filters: any;
  onFiltersChange: (filters: any) => void;
  onApplyFilters: () => void;
  /**
   * The control that opens this sheet. Its owner holds the ref, so the opener is known by identity
   * rather than inferred from whatever happened to hold focus: a touch tap on iOS Safari does not
   * focus a button, and a programmatic click does not either, so a capture from `activeElement` is
   * empty on exactly the paths a phone takes.
   */
  openerRef?: React.RefObject<HTMLElement | null>;
  /**
   * How many filters Apply would act on, computed by the drawer's owner with the same predicate the
   * Apply path uses. Passed in rather than counted here, so the badge cannot count something the
   * button beside it will discard.
   */
  activeCount: number;
}

const SearchFiltersModal: React.FC<SearchFiltersModalProps> = ({
  isOpen,
  onClose,
  filters,
  onFiltersChange,
  onApplyFilters,
  activeCount,
  openerRef
}) => {
  const [filterData, setFilterData] = useState<FilterData>({
    categories: [],
    brands: [],
    priceRange: { min: 0, max: 1000, average: 50 },
    tags: [],
    sortOptions: []
  });
  const [loading, setLoading] = useState(false);
  const [expandedSections, setExpandedSections] = useState({
    categories: true,
    price: true,
    tags: false,
    sort: true
  });
  useEffect(() => {
    if (isOpen) {
      loadFilterData();
    }
  }, [isOpen]);

  const loadFilterData = async () => {
    setLoading(true);
    try {
      const response = await axiosInstance.get('/product/api/search-filters');
      setFilterData(response.data.filters);
    } catch (error) {
      console.error('Failed to load filter data:', error);
    } finally {
      setLoading(false);
    }
  };

  const panelRef = useRef<HTMLDivElement | null>(null);

  // Escape closes this sheet - the same hook the four other off-canvas panels use - but only when the
  // sheet is the topmost layer. It had no Escape handler at all, which is why pressing it on the sheet
  // alone did nothing. Adding one without this guard would reintroduce the row's original symptom in
  // the other direction: the product modal has its own document listener, so in the stacked state one
  // Escape would close both layers at once.
  //
  // The arbitration is by the dialog role rather than by a layer registry: every modal in this app
  // renders role="dialog", so another one that is not this sheet means something is open above it.
  // It is a rule about what is on screen, not a rung comparison, so it holds even if a rung is wrong.
  //
  // "On screen" has to be tested, not assumed. A dialog that stays mounted and hidden - display:none,
  // the hidden attribute, aria-hidden, visibility:hidden - must not stop this sheet answering Escape,
  // or the sheet goes deaf the day a modal stops being unmounted on close. This is a DOM-level test
  // and not a paint test, and its reach is exactly the four signals below, not every way a layer can
  // be hidden. el.style reads inline style only, so a layer hidden by class - className="hidden",
  // which is how most of this app hides things - leaves style.display empty and reads as shown here.
  // No dialog in the tree is hidden that way today. A getComputedStyle version would not close the
  // gap in this suite either: jsdom applies no Tailwind stylesheet, so the computed value would read
  // as shown regardless of class and the assertion would pass without testing anything. If a dialog
  // ever does start hiding by class, the failure is that Escape stops closing this sheet - something
  // a person sees, not something that goes quiet. It also cannot see an overlay that is neither a
  // dialog nor hidden: a popover or a menu above the sheet does not block Escape. The honest general
  // test is "is there a visible layer above me", which a layer registry would answer and this query
  // only approximates.
  const isShown = (el: Element): boolean => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.hidden) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.style?.display === "none" || el.style?.visibility === "hidden") return false;
    return true;
  };
  const closeIfTopmost = () => {
    if (typeof document !== "undefined") {
      const mine = panelRef.current;
      const above = Array.from(document.querySelectorAll('[role="dialog"]')).filter(
        (el) => el !== mine && !(mine && mine.contains(el)) && isShown(el),
      );
      if (above.length > 0) return;
    }
    onClose();
  };
  useEscapeToClose(isOpen, closeIfTopmost);

  // Focus goes into the sheet on open and comes back to whatever opened it on close. Without the
  // first half a keyboard user stays on the page behind the sheet and tabs through it; without the
  // second they land back at the top of the document and lose the control they pressed.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!isOpen) return;
    // The opener comes from the control that opened the sheet, not from focus. Focus is only the
    // fallback, for a caller that has no ref to give: it is empty when the sheet was opened by a
    // touch tap or by a programmatic click, and a restore that depended on it left the keyboard user
    // at the top of the page on exactly those paths.
    const active = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
    const fromOwner = openerRef?.current ?? null;
    returnFocusRef.current = fromOwner ?? (active && active !== document.body ? active : null);
    panelRef.current?.focus();
    return () => {
      // The control can be gone by the time the sheet closes: applying a filter re-renders the page
      // and the toolbar reflows. focus() on a detached node does nothing and leaves the keyboard user
      // on the body, so the target has to still be in the document.
      const target = returnFocusRef.current;
      if (target?.isConnected) target.focus();
    };
  }, [isOpen]);

  // Tab stays inside the sheet. role="dialog" and aria-modal hide the page behind from a screen
  // reader, and they do nothing for a sighted keyboard user: the page under a fixed sheet is still
  // scrollable and still focusable, so without this Tab walks out of the sheet into it - the failure
  // the missing trap was there to prevent, and one that survives the role being added.
  //
  // The set is computed at the moment of the keypress and not captured when the sheet opens: sections
  // expand, the brand and tag lists arrive with the filters request, and a set frozen on open is
  // wrong within a second. What it pins is the two edges - a browser's own Tab does the rest - so a
  // case here holds the wrap, and a keyboard user not being able to leave is the browser measurement
  // on top of it.
  const focusableIn = (root: HTMLElement): HTMLElement[] =>
    Array.from(root.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [tabindex]")).filter(
      // A disabled control is not focusable, so leaving one in the set is exactly how a hand-rolled
      // trap lets focus escape: the wrap target is a control the browser will not focus, the call
      // does nothing, and the next Tab leaves the sheet. tabIndex -1 is the same argument for a
      // control that is focusable but deliberately out of the tab order.
      (el) => !el.hasAttribute("disabled") && el.tabIndex !== -1 && el.getAttribute("aria-hidden") !== "true",
    );

  const onPanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const root = panelRef.current;
    if (!root) return;
    const items = focusableIn(root);
    // The panel itself carries tabIndex={-1} and takes focus on open, so it is in no set; the close
    // control is always rendered, so an empty set is not a state this sheet reaches. The return is
    // there so an empty one cannot throw, not as a claim about behaviour.
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement as HTMLElement | null;
    const at = active ? items.indexOf(active) : -1;
    if (at === -1) {
      // Focus is on the panel itself, which is where opening leaves it: the first Tab goes to the
      // first control and Shift+Tab to the last, rather than out to the page behind.
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && at === 0) {
      event.preventDefault();
      last.focus();
      return;
    }
    if (!event.shiftKey && at === items.length - 1) {
      event.preventDefault();
      first.focus();
    }
  };

  // The page under the sheet keeps scrolling otherwise. The container is fixed and clips its own
  // overflow, which says nothing about the document behind it, so a swipe on the scrim moved the list
  // underneath and closing the sheet left the buyer somewhere they had not scrolled to. The previous
  // value is restored rather than cleared, because the page may have been locked by something else.
  useEffect(() => {
    if (!isOpen) return;
    // Counted rather than saved here: the sheet can be open under the cart, and the release that
    // restores the previous value has to be the last one out, not whichever unmounts first.
    return lockBodyScroll(document.body);
  }, [isOpen]);

  const toggleSection = (section: keyof typeof expandedSections) => {
    setExpandedSections(prev => ({
      ...prev,
      [section]: !prev[section]
    }));
  };

  const handleFilterChange = (key: string, value: any) => {
    onFiltersChange({
      ...filters,
      [key]: value
    });
  };

  const handleTagToggle = (tag: string) => {
    const currentTags = filters.tags || [];
    const newTags = currentTags.includes(tag)
      ? currentTags.filter((t: string) => t !== tag)
      : [...currentTags, tag];
    
    handleFilterChange('tags', newTags);
  };

  const clearAllFilters = () => {
    // The object the sheet opens on, not a second literal of it. This used to rebuild the shape by
    // hand and had already lost `brand`, so Clear All left it undefined where the sheet opens with
    // "" - harmless only because nothing read the difference, and the next key added to the filters
    // would have gone missing the same way.
    onFiltersChange(copyDefaultSearchFilters());
  };

  if (!isOpen) return null;

  return (
    // One element holds the scrim and the panel, so it takes one rung for both, and the scrim goes
    // with the panel it belongs to rather than being left behind at the backdrop rung.
    //
    // The rung is the drawer's, not the modal's. A filter sheet is drawer-shaped and it can open a
    // product modal; the ladder's own comment says a modal sits above a drawer for exactly that
    // reason. Sitting at LAYER.modal put the sheet level with the modal it opens, and the modal -
    // hardcoded at z-20 - painted underneath it, dimmed, with its close control covered.
    <div className="fixed inset-0 overflow-hidden" style={{ zIndex: LAYER.drawer }}>
      <div 
        className="absolute inset-0 bg-black bg-opacity-50"
        onClick={onClose}
      />
      
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="search-filters-title"
        tabIndex={-1}
        onKeyDown={onPanelKeyDown}
        className="absolute right-0 top-0 h-full w-full max-w-md bg-white shadow-xl focus:outline-none"
      >
        <div className="flex flex-col h-full">
          <div className="flex items-center justify-between p-4 border-b border-gray-200">
            <div className="flex items-center space-x-2">
              <Filter size={20} className="text-gray-600" />
              <h2 id="search-filters-title" className="text-lg font-semibold text-gray-900">Filters</h2>
              {activeCount > 0 && (
                <span className="bg-blue-100 text-blue-800 text-xs font-medium px-2 py-1 rounded-full">
                  {activeCount}
                </span>
              )}
            </div>
            <button
              onClick={onClose}
              aria-label="Close filters"
              className="p-2 hover:bg-gray-100 rounded-full transition-colors"
            >
              <X size={20} className="text-gray-500" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-4 space-y-6">
            {loading ? (
              <div className="flex items-center justify-center py-8">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-500"></div>
              </div>
            ) : (
              <>
                <div className="space-y-3">
                  <button
                    onClick={() => toggleSection('sort')}
                    className="flex items-center justify-between w-full text-left"
                  >
                    <h3 className="text-sm font-medium text-gray-900">Sort By</h3>
                    {expandedSections.sort ? (
                      <ChevronUp size={16} className="text-gray-500" />
                    ) : (
                      <ChevronDown size={16} className="text-gray-500" />
                    )}
                  </button>
                  
                  {expandedSections.sort && (
                    <div className="space-y-2">
                      {filterData.sortOptions.map((option) => (
                        <label key={option.value} className="flex items-center space-x-2">
                          <input
                            type="radio"
                            name="sortBy"
                            value={option.value}
                            checked={filters.sortBy === option.value}
                            onChange={(e) => handleFilterChange('sortBy', e.target.value)}
                            className="text-blue-600 focus:ring-blue-500"
                          />
                          <span className="text-sm text-gray-700">{option.label}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
                <div className="space-y-3">
                  <button
                    onClick={() => toggleSection('categories')}
                    className="flex items-center justify-between w-full text-left"
                  >
                    <h3 className="text-sm font-medium text-gray-900">Category</h3>
                    {expandedSections.categories ? (
                      <ChevronUp size={16} className="text-gray-500" />
                    ) : (
                      <ChevronDown size={16} className="text-gray-500" />
                    )}
                  </button>
                  
                  {expandedSections.categories && (
                    <div className="space-y-2">
                      <label className="flex items-center space-x-2">
                        <input
                          type="radio"
                          name="categories"
                          value=""
                          checked={!filters.categories || filters.categories === 'All'}
                          onChange={() => handleFilterChange('categories', '')}
                          className="text-blue-600 focus:ring-blue-500"
                        />
                        <span className="text-sm text-gray-700">All Categories</span>
                      </label>
                      {filterData.categories.map((category) => (
                        <label key={category.value} className="flex items-center space-x-2">
                          <input
                            type="radio"
                            name="categories"
                            value={category.value}
                            checked={filters.categories === category.value}
                            onChange={(e) => handleFilterChange('categories', e.target.value)}
                            className="text-blue-600 focus:ring-blue-500"
                          />
                          <span className="text-sm text-gray-700">
                            {category.name}
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
                <div className="space-y-3">
                  <button
                    onClick={() => toggleSection('price')}
                    className="flex items-center justify-between w-full text-left"
                  >
                    <h3 className="text-sm font-medium text-gray-900">Price Range</h3>
                    {expandedSections.price ? (
                      <ChevronUp size={16} className="text-gray-500" />
                    ) : (
                      <ChevronDown size={16} className="text-gray-500" />
                    )}
                  </button>
                  
                  {expandedSections.price && (
                    <div className="space-y-3">
                      <div className="flex space-x-2">
                        <div className="flex-1">
                          <label htmlFor="search-filters-min-price" className="block text-xs text-gray-500 mb-1">
                            Min Price
                          </label>
                          <input
                            id="search-filters-min-price"
                            type="number"
                            placeholder="0"
                            value={filters.minPrice}
                            onChange={(e) => handleFilterChange('minPrice', e.target.value)}
                            className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                        </div>
                        <div className="flex-1">
                          <label
                            id="search-filters-max-price-label"
                            htmlFor="search-filters-max-price"
                            className="block text-xs text-gray-500 mb-1"
                          >
                            Max Price
                          </label>
                          <input
                            id="search-filters-max-price"
                            type="number"
                            placeholder={filterData.priceRange.max.toString()}
                            value={filters.maxPrice}
                            onChange={(e) => handleFilterChange('maxPrice', e.target.value)}
                            className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                        </div>
                      </div>
                      <div className="px-1">
                        {/* Named after the value it sets rather than the section it sits in: this
                            slider moves `maxPrice`, while the heading above names a range that holds
                            min and max - and that heading sits inside the section's toggle button, so
                            it is already that button's name. Pointing at the Max Price label keeps one
                            copy of the words and leaves each control its own name. */}
                        <input
                          type="range"
                          aria-labelledby="search-filters-max-price-label"
                          // The name says which value this is; without a value text the reader
                          // announces the raw number and the buyer cannot tell a price from a
                          // count. Computed from the same expression the input is set to, so the
                          // two cannot disagree, and re-rendered on every change because it is
                          // read from `filters` at render rather than captured.
                          aria-valuetext={formatEgp(
                            Number(filters.maxPrice || filterData.priceRange.max)
                          )}
                          min={filterData.priceRange.min}
                          max={filterData.priceRange.max}
                          value={filters.maxPrice || filterData.priceRange.max}
                          onChange={(e) => handleFilterChange('maxPrice', e.target.value)}
                          className="w-full h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer slider"
                        />
                        <div className="flex justify-between text-xs text-gray-500 mt-1">
                          <span>{formatEgp(filterData.priceRange.min)}</span>
                          <span>{formatEgp(filterData.priceRange.max)}</span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
                <div className="space-y-3">
                  <button
                    onClick={() => toggleSection('tags')}
                    className="flex items-center justify-between w-full text-left"
                  >
                    <h3 className="text-sm font-medium text-gray-900">Tags</h3>
                    {expandedSections.tags ? (
                      <ChevronUp size={16} className="text-gray-500" />
                    ) : (
                      <ChevronDown size={16} className="text-gray-500" />
                    )}
                  </button>
                  
                  {expandedSections.tags && (
                    <div className="space-y-2 max-h-40 overflow-y-auto">
                      {filterData.tags.slice(0, 15).map((tag) => (
                        <label key={tag.name} className="flex items-center space-x-2">
                          <input
                            type="checkbox"
                            checked={(filters.tags || []).includes(tag.name)}
                            onChange={() => handleTagToggle(tag.name)}
                            className="text-blue-600 focus:ring-blue-500 rounded"
                          />
                          <span className="text-sm text-gray-700">
                            {tag.name}
                            <span className="text-gray-500 ml-1">({tag.count})</span>
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
                <div className="space-y-3">
                  <h3 className="text-sm font-medium text-gray-900">Availability</h3>
                  <label className="flex items-center space-x-2">
                    <input
                      type="checkbox"
                      checked={filters.inStock}
                      onChange={(e) => handleFilterChange('inStock', e.target.checked)}
                      className="text-blue-600 focus:ring-blue-500 rounded"
                    />
                    <span className="text-sm text-gray-700">In Stock Only</span>
                  </label>
                </div>
              </>
            )}
          </div>
          <div className="p-4 border-t border-gray-200 space-y-3">
            <div className="flex space-x-3">
              <button
                onClick={clearAllFilters}
                className="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50 transition-colors text-sm font-medium"
              >
                Clear All
              </button>
              <button
                onClick={() => {
                  onApplyFilters();
                  onClose();
                }}
                className="flex-1 px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors text-sm font-medium"
              >
                Apply Filters
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SearchFiltersModal;
