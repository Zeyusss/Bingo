"use client";

import {useEffect, useState} from "react";

const LOCATION_STORAGE_KEY = "user_location";
const LOCATION_EXPIRY_DAYS = 20;

const getStoredLocation = ()=>{
    if (typeof window === 'undefined') return null;
    
    const storedData = localStorage.getItem(LOCATION_STORAGE_KEY);

    if(!storedData) return null;

    const parsedData = JSON.parse(storedData);
    const expiryTime = LOCATION_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
    const isExpired = Date.now() - parsedData.timestamp > expiryTime;
    return isExpired ? null : parsedData;
}

const useLocationTracking = ()=> {
    const [location , setLocation] = useState<{country:string; city : string} | null>(null);

    useEffect(()=>{
        const stored = getStoredLocation();
        if(stored) {
            setLocation(stored);
            return;
        }

        // https lookup (ip-api.com's free plan is http only, which browsers block on https pages).
        // ipwho.is first, ipapi.co as a fallback; both are free without a key.
        const lookup = async () => {
            try {
                const res = await fetch("https://ipwho.is/");
                const data = await res.json();
                if (data?.success && data?.country && data?.city) {
                    return { status: 'success', country: data.country, city: data.city };
                }
            } catch {}
            const res = await fetch("https://ipapi.co/json/");
            const data = await res.json();
            return data?.country_name && data?.city
                ? { status: 'success', country: data.country_name, city: data.city }
                : { status: 'fail' };
        };
        lookup().then((data)=>{
            if (data?.status === 'success' && data?.country && data?.city) {
                const newLocation = {
                    country : data.country,
                    city: data.city,
                    timestamp : Date.now(),
                }
                localStorage.setItem(LOCATION_STORAGE_KEY,JSON.stringify(newLocation));
                setLocation(newLocation);
            } else {
                const fallbackLocation = {
                    country: "Unknown",
                    city: "Location Not Available",
                    timestamp: Date.now(),
                }
                setLocation(fallbackLocation);
            }
        }).catch((error)=> {
            const fallbackLocation = {
                country: "Unknown",
                city: "Location Not Available",
                timestamp: Date.now(),
            }
            setLocation(fallbackLocation);
        });
    },[]);

    return location;
};
export default useLocationTracking;