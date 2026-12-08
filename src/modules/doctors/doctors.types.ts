/* What the doctors API returns. These shapes never include phone numbers, emails,
profile or user IDs, or timestamps. */

export type DoctorView = {
  id: string;
  fullName: string;
  specialization: string;
  qualification: string;
  experienceYears: number;
  consultationFee: number;
  isActive: boolean;
  /* profiles.avatar_url, or null when the doctor has no photo (the app then shows initials). */
  avatarUrl: string | null;
};

export type ScheduleBlock = { startTime: string; endTime: string; slotDurationMinutes: number };

export type WeeklySchedule = {
  doctorId: string;
  timezone: string;
  days: { dayOfWeek: number; blocks: ScheduleBlock[] }[];
};

export type Slot = { startTime: string; endTime: string };

export type Availability = { doctorId: string; date: string; timezone: string; slots: Slot[] };

/* Free-slot counts per date for one calendar month, limited to the booking window
(clinic today up to MAX_DAYS_AHEAD days). Dates outside the window are left out. */
export type MonthAvailability = {
  doctorId: string;
  month: string;
  timezone: string;
  days: { date: string; freeSlots: number }[];
};
