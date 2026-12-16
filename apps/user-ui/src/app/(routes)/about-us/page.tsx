"use client";
import React from "react";
import { FaFacebookF, FaLinkedinIn, FaInstagram, FaTwitter } from 'react-icons/fa';
// import { HeartIcon } from '@heroicons/react/24/outline'; // Commented out - not used and missing dependency
import Footer from "apps/user-ui/src/shared/components/homepage/Footer";

import { hasSocialLinks, teamMembers } from "apps/user-ui/src/shared/team-members";


const About: React.FC = () => {
  return (

    <div className="min-h-screen    ">
      {/* <div className="  w-[100%]"> */}
      

        <section className="mb-20 text-gray-700 text-lg w-[100%] ">

{/* The banner is a surface, not a photograph. The stock image that used to fill it was the
    theme's, and it was the largest thing on the page: a picture of somebody else's shop behind
    the words "About Us". The heading and the breadcrumb stay, because they are this page's. */}
<div className="bg-gray-900 w-[100%] rounded-lg shadow-lg mb-8 py-16">
  <div className="flex flex-col items-center justify-center text-white text-center px-4">
    {/* The page carries what Bingo is as well as who is behind it, so the banner names the
        product. It said "About Us" while there were four cards; with one person "us" is the same
        claim the cards were making, quieter. */}
    <h1 className="text-5xl font-bold mb-4">About Bingo</h1>
    <nav className="text-sm">
      <span className="hover:underline opacity-80">Home</span>
      <span className="mx-2 opacity-60">/</span>
      <span className="font-medium">About Bingo</span>
    </nav>
  </div>
</div>

        </section>
        {/* The two flatlays and the "About our online store" heading went with the theme: a
            marketplace is not a store, and the pictures were stock. The line this page owns stays
            on its own, without a picture beside it to make it look like a shopfront. */}
        <section className="w-[90%] mx-auto">
          <p className="italic text-gray-700">Developed by <strong className="text-red-400">B</strong>ingo @ 2025.</p>
        </section>

        <section className="  mt-20 pb-16 w-[90%] mx-auto">
          
          {/* One card, so the heading is about one person. It said "Our Team" over four cards,
              three of which were placeholders. The owner chose this wording for both surfaces. */}
          <h2 className="text-4xl font-semibold text-gray-700 mb-8 text-center">About the founder</h2>
          <div className="flex flex-wrap justify-center gap-20 ">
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

        {/* "Why choose handmade" and its four bullets went with the rest of the theme: they
            describe a handmade store's products, and this is a marketplace. No block replaces
            them. What the page says now is the heading, who built it, and who he is. */}






    

      <Footer />





      </div>





    // </div>

  );
}

export default About;