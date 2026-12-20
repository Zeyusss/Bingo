"use client";
import { Star } from "lucide-react";

/**
 * The focus treatment for a star button, in one place.
 *
 * A star picker is five `<button>`s wrapping an icon, and the icon is the whole of what the button
 * paints - so a keyboard user who tabs onto one sees nothing at all unless the button itself draws
 * the focus. Three copies of this widget sat in the tree with `focus:outline-none` and nothing in
 * its place: focusable, and invisible while focused.
 *
 * `focus-visible` rather than `focus`: a person clicking a star with a mouse should not have a ring
 * flash on each of the five as they pick, and the keyboard is the case this exists for. The form is
 * the one `CategoryGrid` already uses for the same reason, so the product keeps one keyboard-focus
 * language rather than a second one.
 */
export const STAR_FOCUS_RING =
  "focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2";

/**
 * Five stars, one rating. Shared because the three copies in the tree were identical - markup,
 * classes and the missing ring - and the next review form will be copied from whichever of them a
 * person happens to open. One component makes the focus treatment impossible to omit.
 */
export default function StarPicker({
  value,
  onChange,
  size = 20,
  label = "Rating",
  disabled = false,
}: {
  /** How many stars are filled, 0 to 5. */
  value: number | null;
  onChange: (rating: number) => void;
  size?: number;
  /** The group's name for a screen reader: "Rating", "Your rating". */
  label?: string;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center gap-2" role="group" aria-label={label}>
      {Array.from({ length: 5 }).map((_, index) => {
        const rating = index + 1;
        const filled = value !== null && index < value;
        return (
          <button
            key={rating}
            // Inside a form these would submit it: the picker is a control, not a submit.
            type="button"
            onClick={() => onChange(rating)}
            disabled={disabled}
            // The icon is the button's only paint, so the name has to be here.
            aria-label={`${rating} of 5 stars`}
            aria-pressed={filled}
            className={`rounded ${STAR_FOCUS_RING}`}
          >
            <Star
              size={size}
              fill={filled ? "#fbbf24" : "#e5e7eb"}
              className="text-yellow-400 hover:scale-110 transition"
            />
          </button>
        );
      })}
    </div>
  );
}
