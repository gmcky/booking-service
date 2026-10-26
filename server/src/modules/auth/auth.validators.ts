import { z } from "zod";
import zxcvbn from "zxcvbn";
import { isValidPhoneNumber } from "libphonenumber-js/min";

export const passwordSchema = z
  .string()
  .min(8)
  .max(128)
  .refine(
    (password) => {
      const result = zxcvbn(password);
      return result.score >= 3;
    },
    {
      message: "Password is too weak or common. Please use a stronger password.",
    },
  );

export const emailSchema = z.string().trim().toLowerCase().email().max(254);

export const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),

  phoneNumber: z
    .string()
    .min(10)
    .max(20)
    .optional()
    .refine(
      (val) => {
        if (!val) return true;
        return isValidPhoneNumber(val);
      },
      {
        message: "Invalid phone number format",
      },
    ),
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Password is required"),
});

export const verifyEmailSchema = z.object({
  token: z.string().min(1, "Token is required"),
});

export const forgotPasswordSchema = z.object({
  email: emailSchema,
});

export const resetPasswordSchema = z.object({
  token: z.string().min(1, "Token is required"),
  newPassword: passwordSchema,
});

export const googleAuthSchema = z.object({
  credential: z.string().min(1, "Credential is required"),
});
