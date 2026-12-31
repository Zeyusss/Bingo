/**
 * A notification's message, with its order reference kept in one piece.
 *
 * At a 418px column the buyer's notice broke at the hyphen inside the number: the line ended
 * "…for order ORD-" and the next began "1042 directly…". Nothing was lost and it still reads as
 * the number, but the one thing these notices add is an identifier, and an identifier split across
 * two lines is the shape that gets misread when someone reads it back to a support agent.
 *
 * So the reference - the word "order" and the number or six-character fragment after it - is
 * rendered in a `whitespace-nowrap` span. The words around it wrap exactly as they did, and the
 * reference does not. The text is unchanged: this splits the same string into pieces and renders
 * them in order, so what a person reads is what was written, character for character.
 */
const ORDER_REFERENCE = /(\border\s+[#A-Z0-9][A-Z0-9-]*)/;

export const NotificationMessage = ({
  message,
  className,
}: {
  message: string;
  className?: string;
}) => {
  const parts = String(message ?? "").split(ORDER_REFERENCE);
  return (
    <p className={className}>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <span key={index} className="whitespace-nowrap">
            {part}
          </span>
        ) : (
          part
        )
      )}
    </p>
  );
};
