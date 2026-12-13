import { redirect } from 'next/navigation';
import { getDashboardBaseUrl } from '@/config/app-urls';

/**
 * The API host has no home page of its own. A person who opens the bare origin
 * (http://localhost:3000, https://api.tirbeo.com) wants the app, so send them
 * to the profile app: http://localhost:3005 in dev, https://myprofile.tirbeo.com
 * in production. Resolved per request so one build serves every environment.
 */
export const dynamic = 'force-dynamic';

export default function RootPage() {
  redirect(getDashboardBaseUrl());
}
