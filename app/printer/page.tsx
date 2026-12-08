import type { Metadata } from "next";
import { PrinterLive } from "@/components/printer-live";

export const metadata: Metadata = {
  title: "3D printer",
  description: "A live camera on my 3D printer, with the progress of whatever it's printing.",
};

export default function PrinterPage() {
  return (
    <main className="page md:max-w-[1040px]">
      <h1 className="title">3D printer</h1>
      <p className="lede max-w-[36rem]">A live look at whatever is printing right now. The camera turns on by itself when a print starts.</p>
      <PrinterLive />
    </main>
  );
}
