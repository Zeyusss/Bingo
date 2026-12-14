"use client";
import React from 'react'
import { FaFacebookF, FaLinkedinIn, FaInstagram, FaTwitter } from 'react-icons/fa';


type TeamMember = {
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

const teamMembers: TeamMember[] = [
  {
    id: 1,
    name: "Zeyad Mohamed",
    role: "Front-end Developer",
    photo: "/assets/zeyad.jpg",
    bio: " 3+ years of experience in Web Development",
    facebook: "https://www.facebook.com/zeyad",
    linkedin: "https://www.linkedin.com/in/zeyad",
    instagram: "https://www.instagram.com/zeyad",
    twitter: "https://twitter.com/zeyad",
  },

  {
    id: 2,
    name: "Mostafa Amin",
    role: "Front-end Developer",
    photo: "/assets/zeyad.jpg",
    bio: "3+ years of experience in Web Development.",
    facebook: "https://www.facebook.com/zeyad",
    linkedin: "https://www.linkedin.com/in/zeyad",
    instagram: "https://www.instagram.com/zeyad",
    twitter: "https://twitter.com/zeyad",
  },
  {
    id: 3,
    name: "Sohila Abdelkhalik",
    role: "Front-end Developer",
    photo: "/assets/zeyad.jpg",
    bio: "3+ years of experience in Web Development.",
    facebook: "https://www.facebook.com/zeyad",
    linkedin: "https://www.linkedin.com/in/zeyad",
    instagram: "https://www.instagram.com/zeyad",
    twitter: "https://twitter.com/zeyad",
  },
  {
    id: 4,
    name: "Mahmoud Mohamed",
    role: "Flutter Developer",
    photo: "/assets/zeyad.jpg",
    bio: "3+ years of experience in Mobile Development.",
    facebook: "https://www.facebook.com/zeyad",
    linkedin: "https://www.linkedin.com/in/zeyad",
    instagram: "https://www.instagram.com/zeyad",
    twitter: "https://twitter.com/zeyad",
  },
];


export default function page() {
  return (


<div>


        <section className='mt-16 mx-auto'>
  {/* The page had no heading at all: it began at the first card, so a screen reader announced a
      list of people with nothing saying what the list was. This is the page's own name, and it is
      the only heading above the cards. */}
  <h1 className="text-4xl font-semibold text-gray-900 text-center">Our team</h1>
  <div className="flex flex-wrap justify-center gap-20  mt-12">
            {teamMembers.map((member) => (
              <div
                key={member.id}
                className="w-[300px] h-[400px] bg-gray-100 rounded-lg shadow-md p-6 flex flex-col items-center relative group cursor-default transition-transform hover:-translate-y-2 hover:shadow-lg"
              >
                <img
                  src={member.photo}
                  alt={member.name}
                  className="w-[200px] h-[300px] border-4 border-gray-400 mb-4 object-cover rounded"
                />
                <h3 className="text-lg font-semibold text-gray-900 text-center">{member.name}</h3>
                <p className="text-gray-600 text-sm text-center">{member.role}</p>
                <p className="text-gray-500 text-xs text-center">{member.bio}</p>


                <div className="absolute inset-0 bg-black bg-opacity-50 flex items-center justify-center space-x-4 opacity-0 invisible group-hover:visible group-hover:opacity-100 transition-opacity rounded-lg p-4 pointer-events-none group-hover:pointer-events-auto">
                  {member.facebook && (
                    <a
                      href={member.facebook}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-gray-200 hover:text-blue-600 transition"
                      aria-label="Facebook"
                    >
                      <FaFacebookF size={28} />
                    </a>
                  )}

                  {member.linkedin && (
                    <a
                      href={member.linkedin}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-gray-200 hover:text-blue-700 transition"
                      aria-label="LinkedIn"
                    >
                      <FaLinkedinIn size={28} />
                    </a>
                  )}

                  {member.instagram && (
                    <a
                      href={member.instagram}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-gray-200 hover:text-pink-500 transition"
                      aria-label="Instagram"
                    >
                      <FaInstagram size={28} />
                    </a>
                  )}

                  {member.twitter && (
                    <a
                      href={member.twitter}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-gray-200 hover:text-sky-500 transition"
                      aria-label="Twitter"
                    >
                      <FaTwitter size={28} />
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>


        </section>


</div>
  );
};