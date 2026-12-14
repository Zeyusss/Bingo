// The team, in one place, because both pages that show it had their own copy.
//
// The two arrays were identical and lived in about-us and our-team, so every correction had to be
// made twice and the pages were one edit away from disagreeing about who is on the team. This is
// the one list; both pages import it.
//
// Two things about the data are deliberate rather than unfinished:
//
// - No social links. All four cards carried the same four links, all pointing at one person, so a
//   visitor who clicked what looked like somebody else's LinkedIn landed on Zeyad's. A link comes
//   back per person when that person gives us one: the card renders the row whenever a member has
//   at least one link, so supplying one is the whole change.
// - One photograph for all four members, and it is Zeyad's. The cards render the image with an
//   empty alt because the person's name is the heading directly under it: announcing "Mostafa
//   Amin, image" over a photograph of somebody else is worse than announcing nothing. Real
//   portraits are the owner's to supply.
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
    role: "Front-end Developer",
    photo: "/assets/zeyad.jpg",
    bio: " 3+ years of experience in Web Development",
  },
  {
    id: 2,
    name: "Mostafa Amin",
    role: "Front-end Developer",
    photo: "/assets/zeyad.jpg",
    bio: "3+ years of experience in Web Development.",
  },
  {
    id: 3,
    name: "Sohila Abdelkhalik",
    role: "Front-end Developer",
    photo: "/assets/zeyad.jpg",
    bio: "3+ years of experience in Web Development.",
  },
  {
    id: 4,
    name: "Mahmoud Mohamed",
    role: "Flutter Developer",
    photo: "/assets/zeyad.jpg",
    bio: "3+ years of experience in Mobile Development.",
  },
];

/** Whether a member has supplied any link at all. The card's social row renders only when one has. */
export const hasSocialLinks = (member: TeamMember): boolean =>
  Boolean(member.facebook || member.linkedin || member.instagram || member.twitter);
