import { Request, Response, NextFunction } from "express";
import { fetchRevenueData, fetchDeviceUsage, fetchWorldActivity, fetchSystemStats, fetchResourceMonitor } from "../../utils/dashboardData";

export async function getRevenue(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const data = await fetchRevenueData();
    res.status(200).json(data);
  } catch (error) {
    console.error("Error fetching revenue data:", error);
    return next(error);
  }
}

export async function getDeviceUsage(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const data = await fetchDeviceUsage();
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
}

export async function getWorldActivity(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const data = await fetchWorldActivity();
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
}

export async function getSystemStats(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const data = await fetchSystemStats();
    res.status(200).json(data);
  } catch (error) {
    console.error("Error fetching system stats:", error);
    return next(error);
  }
}

export async function getResourceMonitor(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const data = await fetchResourceMonitor();
    res.status(200).json(data);
  } catch (error) {
    return next(error);
  }
}
