import express from 'express';

import {  updateUser, deleteUser } from '../../controllers/metier/userController';
import { confirmUser, getUserProfile, login, register, requestPasswordReset, resetPasswordWithOtp } from '../../controllers/metier/authController';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { authGlobalLimit, authIpLimit, authAccountLimit } from "../../middlewares/operationRateLimit";

import { accountOwner } from '../../middlewares/accountOwner';
const router = express.Router();

router.post('/register', authGlobalLimit, authIpLimit, authAccountLimit, register);
router.post('/confirm', authGlobalLimit, authIpLimit, authAccountLimit, confirmUser);
router.post('/login', authGlobalLimit, authIpLimit, authAccountLimit, login);
router.post('/request-reset-password', authGlobalLimit, authIpLimit, authAccountLimit, requestPasswordReset);
router.post('/reset-password', authGlobalLimit, authIpLimit, authAccountLimit, resetPasswordWithOtp);

router.put('/:id', authMiddleware, accountOwner, updateUser);
router.delete('/:id', authMiddleware, accountOwner, deleteUser);
router.get("/me", authMiddleware, getUserProfile);



export default router;
