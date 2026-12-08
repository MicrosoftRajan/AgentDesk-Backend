import { z } from "zod";
import { fullName, pagination, phone } from "../../common/schemas";
import { STAFF_ROLES, SWITCHABLE_ROLES } from "./staff.types";

/* Plan 40. The same email rules as sign-up: trimmed, lower-cased, at most 254 characters. */
const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

const MAX_FEE = 99_999_999.99;

/* The same rules as the admin doctor update (doctors.validation.ts). */
const doctorDetails = z.strictObject({
  specialization: z.string().trim().min(1).max(100),
  qualification: z.string().trim().min(1).max(200),
  experienceYears: z.number().int().min(0).max(80),
  consultationFee: z
    .number()
    .positive()
    .max(MAX_FEE)
    .refine((fee) => Math.abs(Math.round(fee * 100) - fee * 100) < 1e-6, { message: "Use at most 2 decimal places" }),
});

/* Doctor details are required for a doctor and not allowed for anyone else. */
export const createStaffBody = z
  .strictObject({
    fullName,
    email,
    phone: phone.nullish(),
    role: z.enum(STAFF_ROLES),
    doctor: doctorDetails.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.role === "doctor" && !value.doctor) {
      ctx.addIssue({ code: "custom", path: ["doctor"], message: "Doctor details are required for a doctor" });
    }
    if (value.role !== "doctor" && value.doctor) {
      ctx.addIssue({ code: "custom", path: ["doctor"], message: "Doctor details are only for a doctor" });
    }
  });

export const changeRoleBody = z.strictObject({ role: z.enum(SWITCHABLE_ROLES) });

export const emptyBody = z.strictObject({});

export const listStaffQuery = z.strictObject({
  search: z.string().trim().max(100).optional(),
  role: z.enum(STAFF_ROLES).optional(),
  ...pagination,
});

export type CreateStaffBody = z.infer<typeof createStaffBody>;
export type ChangeRoleBody = z.infer<typeof changeRoleBody>;
export type ListStaffQuery = z.infer<typeof listStaffQuery>;
