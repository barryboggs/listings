import "./globals.css";

export const metadata = {
  title: "Listing Manager — Driven Brands",
  description: "Google Business Profile listing manager for Driven Brands",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body className="font-sans antialiased">{children}</body>
    </html>
  );
}
