"use client";
import React from "react";
import { FaFacebookF, FaLinkedinIn, FaInstagram, FaTwitter } from 'react-icons/fa';
// import { HeartIcon } from '@heroicons/react/24/outline'; // Commented out - not used and missing dependency
import Footer from "apps/user-ui/src/shared/components/homepage/Footer";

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

const About: React.FC = () => {
  return (

    <div className="min-h-screen    ">
      {/* <div className="  w-[100%]"> */}
      

        <section className="mb-20 text-gray-700 text-lg w-[100%] ">

<div className="bg-[url('/assets/w-our-team-top-opt.jpg')] bg-cover bg-center w-[100%] h-96 rounded-lg shadow-lg mb-8 relative">
  <div className="absolute inset-0 bg-black bg-opacity-40"></div>
  <div className="absolute inset-0 flex flex-col items-center justify-center text-white text-center px-4">
    <div className="text-center text-white px-4">
      <h1 className="text-5xl font-bold mb-4">About Us</h1>
      <p className="text-lg mb-6">Learn more about our handcrafted journey</p>
      <nav className="text-sm">
        <span className="hover:underline opacity-80">Home</span>
        <span className="mx-2 opacity-60">/</span>
        <span className="font-medium">About Us</span>
      </nav>
    </div>
  </div>
</div>

        </section>
        <section className="w-full mx-auto flex flex-col md:flex-row justify-evenly gap-6 md:gap-2 px-4">
          <div className='flex flex-row gap-5'>
           <img
  src="/assets/il_500x500.3503205565_cn8f.webp"
  alt="About Us"
  className="w-[45%] object-cover rounded-lg"
/>
             <img
  src="/assets/OIP (1).webp"
  alt="About Us"
  className="w-[45%] object-cover rounded-lg"
/>
          </div>
          <div className="flex flex-col mr-3 w-[50%] ">
            <h1 className="text-4xl font-bold text-gray-900 mb-4">About our online store</h1>
            <hr className="border-gray-300 w-[90%]" />
            <div className="flex flex-row justify-between mt-4 w-[90%]">
              <p className="italic">Developed by <strong className="text-red-400">B</strong>ingo @ 2025.</p>
            </div>
          </div>
        </section>

        <section className="  mt-20 w-[90%] mx-auto">
          
          <h2 className="text-4xl font-semibold text-gray-700 mb-8 text-center"> <strong className="text-red-500">O</strong>ur Team</h2>
          <div className="flex flex-wrap justify-center gap-20 ">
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

<section className="flex flex-col md:flex-row items-center justify-center gap-10 px-8 py-10  w-[100%] mx-auto ">



<div className="md:w-1/2">
    <h1 className="text-4xl font-semibold text-black mb-4 pb-2  ml-14">
      Why choose handmade
    </h1>
    <ul className=" pl-6 space-y-2 text-gray-900">
      <li className="ml-8">- Unique, limited pieces that stand out from mass production.</li>
      <li className="ml-8">- Superior materials and careful construction for long-lasting use.</li>
      <li className="ml-8">- Ethical and often local production that supports small makers.</li>
      <li className="ml-8">- Designs that blend form and function — crafted for comfort and beauty.</li>
    </ul>
  </div>

</section>






    

      <Footer />





      </div>





    // </div>

  );
}

export default About;