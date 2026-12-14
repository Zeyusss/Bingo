
"use client";
import { PolicyContentsRail, POLICY_BODY_OFFSET } from "apps/user-ui/src/shared/components/policies/PolicyContentsRail";

// This page described a seller protection programme: eligibility steps, a first-damaged-case
// allowance each calendar year, a start date of 1 August 2022, "Bingo Payments" as a qualification
// requirement, and a promise that a seller who met the steps "will not be held responsible". None
// of it existed. There is no protection state anywhere in the order service - no flag, no column, no
// branch - and every refund path writes a reversal against the seller's own earning row, so the
// seller pays. A page that promises otherwise is a false statement about money, and the owner's
// answer was to remove it rather than build the programme.
//
// What replaces it is the rule the code actually keeps, and nothing else: a refund on a case comes
// off the seller's balance. The expectations below are the practical steps that keep cases from
// being decided against a shop; they are not conditions of coverage, because there is no coverage.
export default function Home() {
  const sections = [
    { id: "section1", title: "Who pays for a refund" },
    { id: "section2", title: "What Bingo expects of sellers" },
  ];

  return (
    <div className="lg:flex">
      <PolicyContentsRail sections={sections} />

      <main className={`${POLICY_BODY_OFFSET} p-8 space-y-12 scroll-smooth`}>
        <div className="bg-[url('/assets/polices_homepage.webp')] bg-cover bg-center w-[100%] h-96 rounded-lg shadow-lg mb-8 flex flex-col items-start justify-center gap-10">
          <p className="text-[80px] text-white font-bold drop-shadow-lg ml-20"></p>
        </div>
        <section className="pb-[70px]">
          <h1 className="text-gray-700 font-bold text-2xl ml-2">Sellers and refunds</h1>
          <p className="text-gray-500 text-[16px] ml-4">
            This page used to describe a protection programme for sellers, under the name the big
            marketplaces give theirs. Bingo does not run one. What happens is simpler, and it is the
            same on every order: when a case is decided in the buyer&apos;s favour, Bingo refunds the
            buyer and the amount comes off the seller&apos;s balance for that order.
          </p>
          <br />
          <p className="text-gray-500 text-[16px] ml-4">
            Nothing covers that cost on the seller&apos;s behalf today - not a fund, not an insurance
            policy, not a warranty. If the balance does not have the money in it, the shortfall stays
            against the shop until later sales cover it. A seller&apos;s legal rights and obligations
            under local law are unaffected by anything on this page.
          </p>
          <ol className="list-decimal pl-5 space-y-1 text-gray-500 mt-2 ml-10">
            <li>Who pays for a refund</li>
            <li>What Bingo expects of sellers</li>
          </ol>
        </section>
        {/* section1 */}
        <section id="section1" className="pt-[100px]">
          <h2 className="text-2xl font-bold mb-4 text-gray-700">Who pays for a refund</h2>
          <p className="text-gray-500 text-[16px] ml-4">
            An order that does not arrive, arrives damaged, or does not match its listing can end in a
            refund to the buyer. Bingo decides the case, refunds the buyer, and records the amount
            against the seller&apos;s balance for that order. The seller carries the cost. There is no
            case in which Bingo absorbs it on the seller&apos;s behalf.
          </p>
          <br />
          <p className="text-gray-500 text-[16px] ml-4">
            How a case is opened, how long a buyer has to open one, and how it is decided are on the{" "}
            <a className="underline" href="/policies/cases">
              Cases Policy
            </a>
            . Refunds themselves are described in the{" "}
            <a className="underline" href="/policies/buyer-policy">
              Buyer Policy
            </a>
            .
          </p>
        </section>
        {/* section2 */}
        <section id="section2" className="pt-[100px] pb-[50px]">
          <h2 className="text-2xl font-bold mb-4 text-gray-700">What Bingo expects of sellers</h2>
          <p className="text-gray-500 text-[16px] ml-4">
            None of these changes who pays for a refund. They are the things that keep a case from
            being decided against a shop in the first place, and a buyer who can see that an order was
            sent properly is a buyer who opens fewer cases.
          </p>

          <ol className="list-decimal pl-5 space-y-1 text-gray-500 mt-2 ml-10">
            <li>
              Ship within the processing time you set on the listing, and mark the order as shipped
              when you send it.
            </li>
            <li>
              Give a tracking number that shows the route and the delivery progress, where the carrier
              provides one.
            </li>
            <li>Ship to the address on the order. If the buyer asks for another address, that is a fraud risk, and cancelling and refunding is the safe answer.</li>
            <li>Package the order so it survives the trip.</li>
            <li>Describe the item accurately, with real photographs of the actual item.</li>
            <li>Fill in your shop policies, especially returns, exchanges and custom orders.</li>
            <li>Keep your shop in good standing: the platform&apos;s rules apply to every shop.</li>
          </ol>
          <br />

          <p className="text-gray-500 text-[16px] ml-4">
            If you have your own insurance, carrier cover or payment-processor cover, claim on it
            first: Bingo does not reimburse what another policy would pay.
          </p>
        </section>
      </main>
    </div>
  );
}
