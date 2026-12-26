"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const bcryptjs_1 = __importDefault(require("bcryptjs"));
const zod_1 = require("zod");
const prisma_1 = require("../lib/prisma");
const auth_1 = require("../middleware/auth");
const member_email_1 = require("../lib/member-email");
const router = (0, express_1.Router)();
const newMemberSchema = zod_1.z.object({
    name: zod_1.z.string().trim().min(2, 'Enter the member’s full name.'),
    email: zod_1.z.string().trim().email('Enter a valid email address.').transform((email) => email.toLowerCase()),
    password: zod_1.z.string().min(8, 'The temporary password must be at least 8 characters.'),
    ministryTeam: zod_1.z.enum(['SINGERS', 'BAND']).default('SINGERS'),
    // false = create the account only; an admin gives ministry access later.
    grantAccess: zod_1.z.boolean().default(true),
});
router.get('/', auth_1.requireAdministrator, async (_request, response) => {
    const users = await prisma_1.prisma.user.findMany({
        select: {
            id: true,
            name: true,
            email: true,
            role: true,
            createdAt: true,
            memberships: { select: { choirId: true, ministryTeam: true, availability: true } },
        },
        orderBy: { createdAt: 'desc' },
    });
    return response.json(users);
});
router.post('/', auth_1.requireAdministrator, async (request, response) => {
    const parsed = newMemberSchema.safeParse(request.body);
    if (!parsed.success)
        return response.status(400).json({ message: parsed.error.issues[0].message });
    const { name, email, password, ministryTeam, grantAccess } = parsed.data;
    try {
        (0, member_email_1.validateMemberEmailConfiguration)();
    }
    catch (error) {
        const message = error instanceof Error ? error.message : 'Member email is not configured.';
        return response.status(503).json({ message });
    }
    const existing = await prisma_1.prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing)
        return response.status(409).json({ message: 'An account already uses that email. Try signing in or enter a different address.' });
    const passwordHash = await bcryptjs_1.default.hash(password, 12);
    const user = await prisma_1.prisma.$transaction(async (transaction) => {
        const choir = await transaction.choir.upsert({
            where: { id: 'elayone-main-choir' },
            update: {},
            create: { id: 'elayone-main-choir', name: 'Elayone Music Ministry', description: 'A ministry serving through music.' },
        });
        const created = await transaction.user.create({
            data: {
                name,
                email,
                passwordHash,
                role: 'MEMBER',
            },
            select: { id: true, name: true, email: true, role: true, createdAt: true },
        });
        if (grantAccess)
            await transaction.membership.create({ data: { userId: created.id, choirId: choir.id, ministryTeam } });
        return created;
    });
    try {
        await (0, member_email_1.sendNewMemberCredentials)({ email: user.email, name: user.name, password });
    }
    catch (error) {
        console.error('[email] Could not send new member credentials:', error);
        try {
            await prisma_1.prisma.user.delete({ where: { id: user.id } });
            return response.status(502).json({ message: 'The account was not saved because the sign-in email could not be delivered. Check the email service settings and try again.' });
        }
        catch (cleanupError) {
            console.error('[users] Could not roll back account after email failure:', cleanupError);
            return response.status(500).json({ message: 'The sign-in email could not be delivered, and the account may already exist. Check the member list before retrying.' });
        }
    }
    return response.status(201).json({
        ...user,
        emailSent: true,
        memberships: grantAccess ? [{ choirId: 'elayone-main-choir', ministryTeam, availability: 'PENDING' }] : [],
    });
});
router.patch('/:userId/role', auth_1.requireAdministrator, async (request, response) => {
    const { role } = request.body ?? {};
    if (!role || !['MEMBER', 'LEADER', 'ADMIN'].includes(role)) {
        return response.status(400).json({ message: 'A valid role is required: MEMBER, LEADER, or ADMIN.' });
    }
    const targetUser = await prisma_1.prisma.user.findUnique({
        where: { id: String(request.params.userId) },
        select: { id: true, email: true, role: true },
    });
    if (!targetUser) {
        return response.status(404).json({ message: 'User not found.' });
    }
    const protectedAdminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    const isProtectedAdmin = protectedAdminEmail && targetUser.email.toLowerCase() === protectedAdminEmail;
    if (isProtectedAdmin && role !== 'ADMIN') {
        return response.status(403).json({ message: 'The configured admin account is protected and cannot be changed to a normal role.' });
    }
    const user = await prisma_1.prisma.user.update({
        where: { id: String(request.params.userId) },
        data: { role },
        select: { id: true, name: true, email: true, role: true, createdAt: true, memberships: { select: { choirId: true, ministryTeam: true, availability: true } } },
    });
    return response.json(user);
});
router.delete('/:userId', auth_1.requireAdministrator, async (request, response) => {
    const userId = String(request.params.userId);
    if (userId === request.userId)
        return response.status(400).json({ message: 'You cannot delete your own account.' });
    const user = await prisma_1.prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, role: true } });
    if (!user)
        return response.status(404).json({ message: 'This account no longer exists.' });
    if (user.role === 'ADMIN')
        return response.status(403).json({ message: 'Administrator accounts cannot be deleted here. Set them as a member first.' });
    // Memberships, event responses, invitations, attendance and assignments are
    // removed by the database (ON DELETE CASCADE); announcements they wrote are
    // kept with no author (ON DELETE SET NULL).
    await prisma_1.prisma.user.delete({ where: { id: user.id } });
    return response.status(204).send();
});
router.patch('/:userId/ministry-team', auth_1.requireAdministrator, async (request, response) => {
    const parsed = zod_1.z.object({
        choirId: zod_1.z.string().trim().min(1),
        ministryTeam: zod_1.z.enum(['SINGERS', 'BAND']),
    }).safeParse(request.body);
    if (!parsed.success)
        return response.status(400).json({ message: 'Choose Singers or Band.' });
    const userId = String(request.params.userId);
    const [user, choir] = await Promise.all([
        prisma_1.prisma.user.findUnique({ where: { id: userId }, select: { id: true } }),
        prisma_1.prisma.choir.findUnique({ where: { id: parsed.data.choirId }, select: { id: true } }),
    ]);
    if (!user)
        return response.status(404).json({ message: 'This account no longer exists.' });
    if (!choir)
        return response.status(404).json({ message: 'This ministry could not be found.' });
    // Choosing a team also (re)links someone who is not part of the ministry,
    // e.g. after being removed, so they can see events and updates again.
    const updated = await prisma_1.prisma.membership.upsert({
        where: { userId_choirId: { userId, choirId: choir.id } },
        update: { ministryTeam: parsed.data.ministryTeam },
        create: { userId, choirId: choir.id, ministryTeam: parsed.data.ministryTeam },
        select: { choirId: true, ministryTeam: true, availability: true },
    });
    return response.json(updated);
});
router.patch('/:userId/password', auth_1.requireAdministrator, async (request, response) => {
    const password = typeof request.body?.password === 'string' ? request.body.password : '';
    if (password.length < 12)
        return response.status(400).json({ message: 'The new password must be at least 12 characters long and include a number and a symbol.' });
    const targetUser = await prisma_1.prisma.user.findUnique({ where: { id: String(request.params.userId) }, select: { id: true, name: true } });
    if (!targetUser)
        return response.status(404).json({ message: 'User not found.' });
    await prisma_1.prisma.user.update({ where: { id: targetUser.id }, data: { passwordHash: await bcryptjs_1.default.hash(password, 12) } });
    return response.json({ message: `Password reset for ${targetUser.name}.` });
});
router.patch('/:userId/password/self', async (request, response) => {
    if (request.userId !== String(request.params.userId)) {
        return response.status(403).json({ message: 'You can only change your own password.' });
    }
    const { currentPassword, newPassword } = request.body ?? {};
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
        return response.status(400).json({ message: 'Current password and new password are required.' });
    }
    if (newPassword.length < 8)
        return response.status(400).json({ message: 'The new password must be at least 8 characters.' });
    const targetUser = await prisma_1.prisma.user.findUnique({
        where: { id: String(request.params.userId) },
        select: { id: true, name: true, passwordHash: true },
    });
    if (!targetUser)
        return response.status(404).json({ message: 'User not found.' });
    const valid = targetUser.passwordHash ? await bcryptjs_1.default.compare(currentPassword, targetUser.passwordHash) : false;
    if (!valid)
        return response.status(401).json({ message: 'The current password is incorrect.' });
    await prisma_1.prisma.user.update({
        where: { id: targetUser.id },
        data: { passwordHash: await bcryptjs_1.default.hash(newPassword, 12) },
    });
    return response.json({ message: `Your password has been updated successfully.` });
});
exports.default = router;
