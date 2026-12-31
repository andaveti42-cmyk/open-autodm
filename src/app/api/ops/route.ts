import { getAuthenticatedUser } from '@/lib/auth';
import { channels, problems, snapshot } from '@/lib/ops';

export async function GET(request:Request) {
  const user=await getAuthenticatedUser(request);
  if(!user || user.id!==process.env.SETUP_ADMIN_USER_ID) return new Response(null,{status:403});
  try {
    const data=await snapshot();
    return Response.json({...data,issues:problems(data),channels:channels()},{headers:{'Cache-Control':'private, no-store'}});
  } catch {
    return Response.json({error:'Health data unavailable'},{status:503});
  }
}
