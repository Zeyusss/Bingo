import { Router } from 'express';
import { 
  getAllCronJobs, 
  getCronJobDetails, 
  getCronJobCategories,
  getCronJobsStats 
} from '../controllers/cron-jobs';
import isAuthenticated from '@packages/middleware/isAuthenticated';
import { isAdmin } from '@packages/middleware/authorizeRoles';

const router = Router();

// Get all cron jobs with pagination, search, and filtering
router.get('/all', isAuthenticated, isAdmin, getAllCronJobs);

// Get cron jobs statistics
router.get('/stats', isAuthenticated, isAdmin, getCronJobsStats);

// Get available categories for filtering
router.get('/categories', isAuthenticated, isAdmin, getCronJobCategories);

// Get detailed information about a specific cron job
router.get('/details/:jobId', isAuthenticated, isAdmin, getCronJobDetails);

export default router;
