

import React from "react";
import { ShieldCheck, FileText, Users, ShoppingBag, AlertCircle, Gavel } from "lucide-react";
import { POLICY_PAGES } from "apps/user-ui/src/shared/configs/policy-pages";

export default function Page() {
  const icons: Record<string, typeof AlertCircle> = {
    prohibites: AlertCircle,
    intellectual: FileText,
    "off-platform": ShieldCheck,
    "content-policy": FileText,
    handmade: Users,
    commuinty: Users,
    "buyer-policy": ShoppingBag,
    cases: Gavel,
    discrimination: AlertCircle,
    "seller-policy": ShieldCheck,
  };
  const policies = POLICY_PAGES.map((page) => ({
    title: page.title,
    href: `/policies/${page.slug}`,
    icon: icons[page.slug] ?? FileText,
  }));

  return (
    <div>
      <div className="w-[100%]">
        <img src="/assets/policy2-612x612.jpg" alt="Bingo policies" className="w-[100%] h-[500px]"/>
        {/* <div className="bg-[url('/assets/policy2-612x612.jpg')] bg-cover bg-center w-[100%] h-[400px] rounded-lg shadow-lg mb-8 flex flex-col items-start justify-center gap-10"></div> */}
      </div>
    <div className="max-w-6xl mx-auto px-6 py-12">
      <h1 className="text-4xl font-bold mb-10 text-center">Our Policies</h1>
      <div className="grid gap-6 sm:grid-cols-1 lg:grid-cols-2">
        {policies.map((policy,index) => {
          const Icon = policy.icon;
          const lastcard = index === policies.length - 1;
          return (
            <a
              key={policy.href}
              href={policy.href}
              
             className={`flex items-start gap-3 p-5 border border-gray-300 rounded-2xl shadow-sm hover:shadow-md hover:bg-gray-50 transition
          ${lastcard ? "lg:col-span-2" : ""}`}
      >
            
              <Icon className="w-6 h-6 text-blue-600 mt-1" />
              <span className="font-medium text-lg">{policy.title}</span>
            </a>
          );
        })}
      </div>
    </div>
    </div>
  );
}
