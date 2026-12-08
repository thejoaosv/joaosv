import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

const lisbonClock = new Intl.DateTimeFormat("en", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "Europe/Lisbon", // same zone as Porto
  timeZoneName: "shortOffset", // "GMT" or "GMT+0" in winter (varies by engine), "GMT+1" in summer
})

/** "14:05 WET": a time in Portugal, as the nav clock shows it. */
export function formatLisbonTime(date: Date) {
  const parts = lisbonClock.formatToParts(date)
  const part = (type: string) => parts.find((p) => p.type === type)?.value
  const zone = part("timeZoneName") === "GMT+1" ? "WEST" : "WET"
  return `${part("hour")}:${part("minute")} ${zone}`
}

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
