import type {  AxiosRequestConfig } from "axios";

export interface CustomAxiosRequestConfig extends AxiosRequestConfig {
requireAuth?:boolean;
_retry?:boolean;
// A request the buyer did not make - a background re-check - says nothing when
// it fails. Its failure is handled where the request was made, in the buyer's
// own words, or not at all.
quiet?:boolean;
}