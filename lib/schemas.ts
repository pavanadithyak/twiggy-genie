import { z } from 'zod';
import { CITY_CENTRES, MAX_CART_QUANTITY } from './config';
import { ALLERGENS, DIETS } from './policy';

const cityValues = Object.keys(CITY_CENTRES) as [string, ...string[]];

export const citySchema = z.enum(cityValues);
export const dietSchema = z.enum(DIETS);
export const allergenSchema = z.enum(ALLERGENS);

export const profileSchema = z
  .object({
    city: citySchema,
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    diet: dietSchema,
    allergens: z.array(allergenSchema).optional().default([]),
    budget: z.number().int().positive().nullable().optional(),
    // Optional delivery address text. Set only from the profile page or signup.
    address: z.string().trim().max(200).nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.lat === undefined) !== (value.lng === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'lat and lng must be given together',
        path: ['lat'],
      });
    }
  });

export type ProfileInput = z.infer<typeof profileSchema>;

export const evalUserSchema = z.object({
  diet: dietSchema,
  allergens: z.array(allergenSchema).optional().default([]),
  city: citySchema,
  budget: z.number().int().positive().nullable().optional(),
});

export type EvalUserInput = z.infer<typeof evalUserSchema>;

export const signupSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(200),
  profile: profileSchema.optional(),
});

export type SignupInput = z.infer<typeof signupSchema>;

export const loginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(200),
});

export type LoginInput = z.infer<typeof loginSchema>;

export const constraintsSchema = z
  .object({
    diet: dietSchema.nullable().optional(),
    exclude_allergens: z.array(allergenSchema).nullable().optional(),
    max_total: z.number().int().positive().nullable().optional(),
    max_eta_min: z.number().positive().nullable().optional(),
    budget_override: z.boolean().optional(),
  })
  .strict();

export type ConstraintsInput = z.infer<typeof constraintsSchema>;

export const searchSchema = z.object({
  cuisine: z.string().trim().min(1).max(100).optional(),
  veg: z.boolean().optional(),
  max_price: z.number().int().positive().optional(),
  min_rating: z.number().min(0).max(5).optional(),
  max_eta_min: z.number().positive().optional(),
  exclude_allergens: z.array(allergenSchema).optional(),
});

export type SearchInput = z.infer<typeof searchSchema>;

export const addToCartSchema = z.object({
  dish_id: z.string().trim().min(1).max(64),
  quantity: z.number().int().min(0).max(MAX_CART_QUANTITY),
  mode: z.enum(['add', 'set']).optional().default('add'),
  constraints: constraintsSchema.optional(),
});

export type AddToCartInput = z.infer<typeof addToCartSchema>;

export const previewSchema = z.object({
  acknowledged_total: z.number().int().positive().nullable().optional(),
});

export type PreviewInput = z.infer<typeof previewSchema>;

export const placeSchema = z.object({
  confirmation_id: z.string().trim().min(1).max(100),
});

export type PlaceInput = z.infer<typeof placeSchema>;

export const orderIdSchema = z.object({
  order_id: z.string().trim().min(1).max(100),
});

export const chatSchema = z
  .object({
    session_id: z.string().trim().min(1).max(100).optional(),
    text: z.string().trim().min(1).max(2000).optional(),
    action: z.enum(['confirm']).optional(),
  })
  .refine((v) => v.action === 'confirm' || (v.text != null && v.text.length > 0), {
    message: 'text or action is required',
    path: ['text'],
  });

export type ChatRequest = z.infer<typeof chatSchema>;
