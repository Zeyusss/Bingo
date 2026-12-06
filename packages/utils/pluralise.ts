// Row 389. A number and its noun agree in English, and the product printed the
// noun with an s whatever the number was: "1 comments" in the post page's meta
// line and above its comment list, and on the homepage card's hover label. One
// helper, because the next place that prints a count should not have to remember
// which way to spell it.
//
// The number is part of the result on purpose: callers write
// {pluralise(n, "comment")} rather than {n} {pluralise(...)}, so the number and
// the noun cannot drift apart at a call site.
//
// The plural is a parameter for the words this does not cover: "1 person" and
// "2 people" do not come from appending an s.
export const pluralise = (
  count: number,
  singular: string,
  plural: string = `${singular}s`
): string => `${count} ${count === 1 ? singular : plural}`;
