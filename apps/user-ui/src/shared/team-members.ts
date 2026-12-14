// Who is on the team, in one place, because both pages that show it had their own copy.
//
// The two arrays were identical and lived in about-us and our-team, so every correction had to be
// made twice and the pages were one edit away from disagreeing about who is on the team. This is
// the one list; both pages import it.
//
// It holds one person, and that is the fact rather than an unfinished list. The three other cards
// this list used to carry - two more front-end developers and a Flutter developer, each with the
// same photograph and the same sentence about three years of experience - were names the owner had
// put there as placeholders. Nobody else has worked on this project, so the cards said a team
// existed where there is one person. They are gone, and the guard in
// tests/unit/team-members-one-person.spec.tsx keeps them gone: a seed or a fixture that puts a name
// back has to red that case first.
//
// Two consequences of the size, both deliberate:
//
// - The photograph is his own. While there were four cards they all showed this one file, which is
//   why the cards read as four people over one face; with one card the image and the name under it
//   are the same person.
// - No social links. The four cards all carried the same four links, all pointing at him, so a
//   visitor who clicked what looked like somebody else's LinkedIn landed on his. A link comes back
//   when there is a person to attach it to: the card renders the row whenever a member has at least
//   one link, so supplying one is the whole change.
export type TeamMember = {
  id: number;
  name: string;
  role: string;
  photo: string;
  bio: string;
  facebook?: string;
  linkedin?: string;
  instagram?: string;
  twitter?: string;
};

export const teamMembers: TeamMember[] = [
  {
    id: 1,
    name: "Zeyad Mohamed",
    // Not the string that used to repeat on three cards. This is what is true of him: he built
    // Bingo, it began as his ITI graduation project, and it is his startup.
    role: "Founder and developer",
    photo: "/assets/zeyad.jpg",
    bio: "Bingo was his ITI graduation project and is now his startup. Full-stack developer, Angular and Node.",
  },
];

/** Whether a member has supplied any link at all. The card's social row renders only when one has. */
export const hasSocialLinks = (member: TeamMember): boolean =>
  Boolean(member.facebook || member.linkedin || member.instagram || member.twitter);
