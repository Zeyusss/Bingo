import { redirect } from "next/navigation";

// One verification page, not two.
//
// The dashboard, the settings menu and the homepage all send sellers here, but
// this page had no signed-contract upload slot while the API refuses to submit
// without one, so every submit from it came back 400. /verification is the page
// that collects all four documents and the terms acceptance, so this route just
// points there and every existing link keeps working.
export default function VerificationSettingsRedirect() {
  redirect("/verification");
}
