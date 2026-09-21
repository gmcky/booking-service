import type { PrismaClient } from "@prisma/client";

// The real token only exists in the emailed link, so tests set the column that
// requireVerifiedEmail reads instead of going through the verify endpoint.
export async function markEmailVerified(prisma: PrismaClient, userId: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { emailVerifiedAt: new Date() },
  });
}
