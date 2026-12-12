import type { MemberRoleCategory, RoleCategory, Seat } from '@swarmide/shared';

export function defaultMemberRoleCategory(access: Seat['access']): MemberRoleCategory {
  return access === 'write' ? 'impl' : 'review';
}

export function memberRoleCategoryOf(seat: Pick<Seat, 'access'> & { roleCategory?: RoleCategory }): MemberRoleCategory {
  return seat.roleCategory && seat.roleCategory !== 'lead' ? seat.roleCategory : defaultMemberRoleCategory(seat.access);
}

/** Resolves the explicit role category for a seat (never guessed from handle or charter prose). */
export function roleCategoryOf(seat: Pick<Seat, 'role' | 'access'> & { roleCategory?: RoleCategory }): RoleCategory {
  if (seat.role === 'lead') return 'lead';
  return memberRoleCategoryOf(seat);
}
