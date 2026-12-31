import Header from "../shared/widgets";
import "./global.css";
import AppProviders from "./providers";
import "slick-carousel/slick/slick.css";
import "slick-carousel/slick/slick-theme.css";
import SideCartWrapper from "../shared/components/cart/SideCartWrapper";
import LoginPromptWrapper from "../shared/components/auth/LoginPromptWrapper";
import PersonalizationModal from "../shared/components/modals/PersonalizationModal";
import { cashOnDeliveryEnabled, cardPaymentEnabled } from "@packages/utils/payment-method";
import { CashFlagProvider, CardFlagProvider } from "../shared/components/homepage/cash-flag-context";
export const metadata = {
  title: "Bingo",
  description: "Bingo",
};


export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body 
        className="page-surface"
        suppressHydrationWarning
        style={{
          backgroundImage: "url('/assets/bingo-page-surface.webp')",
          backgroundRepeat: "repeat",
          backgroundSize: "auto", 
        }}>
        <AppProviders>
          {/* Row 325: the deploy's cash switch, read once here because this is the only server
              component every route passes through. A page cannot forget it - there is nothing on
              a page to forget. Row 3403: the card switch is read in the same place, for the same
              reason, and read the same way - only "false" is off. */}
          <CashFlagProvider value={cashOnDeliveryEnabled(process.env.ENABLE_COD)}>
          <CardFlagProvider value={cardPaymentEnabled(process.env.CARD_PAYMENT_ENABLED)}>
          <Header />
          {children}
          <SideCartWrapper />
          <LoginPromptWrapper />
          <PersonalizationModal />
          </CardFlagProvider>
          </CashFlagProvider>
        </AppProviders>
        </body>
    </html>
  );
}
