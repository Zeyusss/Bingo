"use client";
import React from 'react'
import { FaFacebookF, FaLinkedinIn, FaInstagram, FaTwitter } from 'react-icons/fa';

import Footer from "apps/user-ui/src/shared/components/homepage/Footer";


import { hasSocialLinks, teamMembers } from "apps/user-ui/src/shared/team-members";



export default function page() {
  return (


<div>


        {/* The heading had no side padding: at 390 it ran from x=0 to the right edge, which reads as
            a page that lost its layout even though nothing overflowed. The padding is on the section
            so the heading and the card share it, and the bottom padding is what stops the card
            floating in a band of white above the footer. */}
        <section className='mt-16 mx-auto px-4 pb-16'>
  {/* One person, so the page is about him rather than about a team. It had no heading at all
      until recently - it began at the first card, so a screen reader announced a list of people
      with nothing saying what the list was - and the heading it got then said "Our team", which
      was true of four cards and is wrong for one. The owner chose this wording. */}
  <h1 className="text-4xl font-semibold text-gray-900 text-center">About the founder</h1>
  <div className="flex flex-wrap justify-center gap-20  mt-12">
            {teamMembers.map((member) => (
              <div
                key={member.id}
                data-testid="founder-card"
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


                {hasSocialLinks(member) ? (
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
                ) : null}
              </div>
            ))}
          </div>


        </section>

        <Footer />

</div>
  );
};