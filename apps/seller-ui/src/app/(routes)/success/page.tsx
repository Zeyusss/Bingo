import { redirect } from "next/navigation";

// Stripe onboarding used to send sellers here and this page just said
// "success", whether or not the account was actually able to take payments.
// Onboarding links now go to the payout settings page, which reads the real
// status; this stays as a redirect for links created before that change.
const Page = () => {
  redirect("/settings/payments?stripe=return");
};

export default Page;
