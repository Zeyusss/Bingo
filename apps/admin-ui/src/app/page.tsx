"use client";
import { useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import Input from "packages/ui/components/inputs";
import React, { useState, useEffect } from "react";
import { useForm } from "react-hook-form";
import axios, { AxiosError } from "axios";
import { Modal } from "packages/ui";

import { setLoggingOut } from "../utils/axiosInstance";
import useAdmin, { isAdminAuthFailure, setAdminLoggingOut } from "../hooks/useAdmin";

// Signing in, in the two steps the server now requires (docs/security/admin-2fa.md).
//
// The password step no longer signs anyone in: it leaves a short-lived challenge cookie
// and answers with which step comes next. An admin who has an authenticator is asked for a
// code; an admin who has none is walked through setting one up, because that is the only
// door such an account has. A recovery code is the way through when the phone is gone.
//
// The latches are cleared at the end - the moment a session actually starts - and not after
// the password step, where there is still no session to refresh.
type FormData = {
  email: string;
  password: string;
};

type Step = "password" | "code" | "enrol" | "codes";

const SERVER = process.env.NEXT_PUBLIC_SERVER_URI;

const post = (path: string, body: Record<string, unknown> = {}) =>
  axios.post(`${SERVER}${path}`, body, { withCredentials: true });

const messageOf = (error: unknown, fallback: string): string => {
  const body = (error as AxiosError<{ message?: string; restricted?: boolean }>)?.response?.data;
  return body?.message || fallback;
};

/** Groups a base32 key in fours: a person typing thirty-two characters off a screen
 * miscounts without the groups, and an authenticator app accepts the spaces. */
const grouped = (secret: string): string => (secret.match(/.{1,4}/g) ?? []).join(" ");

const Page = () => {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<FormData>();
  const [serverError, setServerError] = useState<string | null>(null);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [showRestrictedModal, setShowRestrictedModal] = useState(false);
  const [step, setStep] = useState<Step>("password");
  const [code, setCode] = useState("");
  const [enrolment, setEnrolment] = useState<{ secret: string; otpauthUri: string; account: string } | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [useRecovery, setUseRecovery] = useState(false);
  const [copied, setCopied] = useState<"secret" | "codes" | null>(null);
  const router = useRouter();
  const { admin, isLoading, isError, error, refetch } = useAdmin();

  // A session read that failed is not the same thing as nobody being signed in, and this page
  // is where the difference matters: `isAdminAuthFailure` says the server answered that there is
  // no session (400/401, or a 403 for a demoted admin), and anything else - a 500, a dropped
  // connection - means the question was never answered. The form below renders either way, so
  // without this line a failed read was indistinguishable from being signed out, and an admin
  // who was still signed in typed their password again to find out.
  //
  // The sentence says what happened and offers the one control this page has: the same read,
  // asked again. It does not promise a session exists or that one does not - the read that would
  // say so is the read that failed.
  const sessionUnreadable = isError && !isAdminAuthFailure(error);

  useEffect(() => {
    if (!isLoading && admin) {
      router.replace("/dashboard");
    }
  }, [admin, isLoading, router]);

  /** The session starts here, so this is where the sign-out latches are cleared: they are
   * module-level booleans, and a sign-out that stayed on this page left them set, which
   * made every later 401 refuse to refresh. */
  const finish = () => {
    setServerError(null);
    setLoggingOut(false);
    setAdminLoggingOut(false);
    refetch();
    router.replace("/dashboard");
  };

  const loginMutation = useMutation({
    mutationFn: async (data: FormData) => (await post("/api/login-admin", data)).data,
    onSuccess: (data: { mfaEnrolmentRequired?: boolean; mfaRequired?: boolean }) => {
      setServerError(null);
      if (data?.mfaEnrolmentRequired) {
        setStep("enrol");
        startEnrolment.mutate();
        return;
      }
      setStep("code");
    },
    onError: (error: AxiosError) => {
      setServerError(messageOf(error, "Invalid Credentials"));
      if ((error.response?.data as { restricted?: boolean })?.restricted) {
        setShowRestrictedModal(true);
      }
    },
  });

  const startEnrolment = useMutation({
    mutationFn: async () => (await post("/api/admin-mfa/enrol/start")).data,
    onSuccess: (data: { secret: string; otpauthUri: string; account: string }) => {
      setEnrolment(data);
      setServerError(null);
    },
    onError: (error) => setServerError(messageOf(error, "Could not start the authenticator setup. Sign in again.")),
  });

  const verifyMutation = useMutation({
    mutationFn: async () => (await post("/api/admin-mfa/verify", { code })).data,
    onSuccess: () => finish(),
    onError: (error) => setServerError(messageOf(error, "That code did not match.")),
  });

  const recoveryMutation = useMutation({
    mutationFn: async () => (await post("/api/admin-mfa/recovery", { code })).data,
    onSuccess: () => finish(),
    onError: (error) => setServerError(messageOf(error, "That recovery code did not work.")),
  });

  const confirmEnrolment = useMutation({
    mutationFn: async () => (await post("/api/admin-mfa/enrol/confirm", { code })).data,
    onSuccess: (data: { recoveryCodes?: string[] }) => {
      setRecoveryCodes(data?.recoveryCodes ?? []);
      setServerError(null);
      setStep("codes");
    },
    onError: (error) => setServerError(messageOf(error, "That code did not match. Check the app and try again.")),
  });

  const onSubmit = (data: FormData, event?: React.BaseSyntheticEvent) => {
    event?.preventDefault();
    loginMutation.mutate(data);
  };

  const copy = async (kind: "secret" | "codes", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setServerError("Copying did not work in this browser. Select the text and copy it.");
    }
  };

  const codeForm = (
    <form
      className="w-full space-y-5 mt-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (useRecovery) recoveryMutation.mutate();
        else verifyMutation.mutate();
      }}
    >
      <div>
        <label className="block text-gray-700 mb-1">
          {useRecovery ? "Recovery code" : "Code from your authenticator app"}
        </label>
        <Input
          label=""
          placeholder={useRecovery ? "XXXXX-XXXXX" : "123456"}
          value={code}
          onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
              setCode(event.target.value)
            }
          inputMode={useRecovery ? "text" : "numeric"}
          autoComplete="one-time-code"
          autoFocus
        />
        <p className="text-sm text-gray-500 mt-2">
          {useRecovery
            ? "One of the ten codes you saved when you set the authenticator up. Each one works once."
            : "Six digits. They change every thirty seconds."}
        </p>
      </div>
      <button
        disabled={verifyMutation.isPending || recoveryMutation.isPending}
        className="w-full mt-2 text-xl flex justify-center font-semibold font-Poppins cursor-pointer bg-blue-600 hover:bg-blue-700 text-white py-2 rounded-lg transition"
        type="submit"
      >
        {verifyMutation.isPending || recoveryMutation.isPending ? (
          <div className="h-6 w-6 border-2 border-gray-100 border-t-transparent rounded-full animate-spin" />
        ) : (
          <>Continue</>
        )}
      </button>
      <button
        type="button"
        className="w-full text-sm text-blue-600 hover:text-blue-800"
        onClick={() => {
          setUseRecovery(!useRecovery);
          setCode("");
          setServerError(null);
        }}
      >
        {useRecovery ? "Use a code from the app instead" : "Lost your phone? Use a recovery code"}
      </button>
    </form>
  );

  const enrolForm = (
    <div className="w-full space-y-4 mt-2">
      <p className="text-gray-600 text-sm">
        This account moves money, so a password is not enough. Add it to an authenticator app
        (Google Authenticator, 1Password, Authy) and enter the six-digit code it shows.
      </p>
      {enrolment ? (
        <div className="space-y-2">
          <p className="text-gray-700 text-sm font-medium">Type this key into the app:</p>
          <div className="flex items-center gap-2">
            <code className="flex-1 break-all rounded border border-gray-300 bg-gray-50 px-3 py-2 text-sm tracking-wider">
              {grouped(enrolment.secret)}
            </code>
            <button
              type="button"
              onClick={() => copy("secret", enrolment.secret)}
              className="rounded bg-gray-200 px-3 py-2 text-sm hover:bg-gray-300"
            >
              {copied === "secret" ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="text-xs text-gray-500">
            On a phone reading this page,{" "}
            <a className="text-blue-600 underline" href={enrolment.otpauthUri}>
              open the key in the authenticator app
            </a>{" "}
            instead of typing it. The app calls the account {enrolment.account}.
          </p>
        </div>
      ) : (
        <p className="text-sm text-gray-500">Getting a key…</p>
      )}
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          confirmEnrolment.mutate();
        }}
      >
        <div>
          <label className="block text-gray-700 mb-1">The code the app shows</label>
          <Input
            label=""
            placeholder="123456"
            value={code}
            onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
              setCode(event.target.value)
            }
            inputMode="numeric"
            autoComplete="one-time-code"
          />
        </div>
        <button
          disabled={confirmEnrolment.isPending || !enrolment}
          className="w-full text-xl flex justify-center font-semibold font-Poppins cursor-pointer bg-blue-600 hover:bg-blue-700 text-white py-2 rounded-lg transition"
          type="submit"
        >
          {confirmEnrolment.isPending ? (
            <div className="h-6 w-6 border-2 border-gray-100 border-t-transparent rounded-full animate-spin" />
          ) : (
            <>Turn on the authenticator</>
          )}
        </button>
      </form>
    </div>
  );

  const codesPanel = (
    <div className="w-full space-y-4 mt-2">
      <p className="text-gray-700 text-sm">
        Save these ten codes somewhere safe - a password manager, or printed. Each one signs
        you in once if you lose your phone. This is the only time they are shown.
      </p>
      <div className="grid grid-cols-2 gap-2 rounded border border-gray-300 bg-gray-50 p-3 font-mono text-sm">
        {recoveryCodes.map((value) => (
          <span key={value}>{value}</span>
        ))}
      </div>
      <button
        type="button"
        onClick={() => copy("codes", recoveryCodes.join("\n"))}
        className="w-full rounded bg-gray-200 py-2 text-sm hover:bg-gray-300"
      >
        {copied === "codes" ? "Copied" : "Copy all ten"}
      </button>
      <button
        type="button"
        onClick={finish}
        className="w-full text-xl font-semibold font-Poppins cursor-pointer bg-blue-600 hover:bg-blue-700 text-white py-2 rounded-lg transition"
      >
        I have saved them
      </button>
    </div>
  );

  return (
    <div className="relative w-full min-h-screen flex items-center justify-center overflow-hidden bg-gradient-to-br from-blue-100 via-purple-100 to-pink-100">
      <div className="absolute top-0 left-0 w-full h-full pointer-events-none z-0">
        <div
          className="absolute w-96 h-96 bg-blue-300 opacity-30 rounded-full filter blur-3xl animate-blob1"
          style={{ top: "-6rem", left: "-6rem" }}
        ></div>
        <div
          className="absolute w-96 h-96 bg-pink-300 opacity-30 rounded-full filter blur-2xl animate-blob2"
          style={{ bottom: "-6rem", right: "-6rem" }}
        ></div>
      </div>
      <div className="relative z-10 md:w-[420px] p-8 glassy-card shadow-2xl flex flex-col items-center animate-fadein">
        <div className="mb-4">
          <svg
            width="48"
            height="48"
            viewBox="0 0 48 48"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <rect width="48" height="48" rx="12" fill="#2563eb" />
            <path d="M24 14L32 34H16L24 14Z" fill="white" />
          </svg>
        </div>
        <h1 className="text-3xl pb-2 font-semibold text-center text-gray-900 font-Poppins">
          Welcome Admin
        </h1>
        <p className="text-center text-lg font-medium py-2 text-gray-500">
          {step === "password" && "Login to your admin dashboard"}
          {step === "code" && "One more step"}
          {step === "enrol" && "Set up your authenticator"}
          {step === "codes" && "Your recovery codes"}
        </p>

        {sessionUnreadable && (
          <p
            role="status"
            className="w-full mb-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
          >
            We could not check whether you are already signed in, so this form may be asking you
            for a password you do not need.{" "}
            <button type="button" onClick={() => refetch()} className="underline">
              Try again
            </button>
          </p>
        )}

        {step === "password" && (
          <form
            className="w-full space-y-5 mt-2"
            onSubmit={handleSubmit(onSubmit)}
            method="POST"
          >
            <div>
              <label className="block text-gray-700 mb-1">Email</label>
              <Input
                label=""
                placeholder="Support@bingo.com"
                {...register("email", {
                  required: "Email is required",
                  pattern: {
                    value: /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,4}$/,
                    message: "Invalid email address",
                  },
                })}
                type="email"
              />
              {errors.email && (
                <p className="text-red-500 text-sm mt-1">
                  {String(errors.email.message)}
                </p>
              )}
            </div>
            <div>
              <label className="block text-gray-700 mb-1">Password</label>
              <div className="relative">
                <Input
                  label=""
                  type={passwordVisible ? "text" : "password"}
                  placeholder="***********"
                  {...register("password", {
                    required: "Password is required",
                  })}
                />
                <button
                  type="button"
                  onClick={() => setPasswordVisible(!passwordVisible)}
                  className="absolute inset-y-0 right-3 flex items-center text-gray-400"
                >
                  {passwordVisible ? (
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-5 w-5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                      />
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                      />
                    </svg>
                  ) : (
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      className="h-5 w-5"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.542-7a9.956 9.956 0 012.223-3.592m3.31-2.687A9.956 9.956 0 0112 5c4.478 0 8.268 2.943 9.542 7a9.973 9.973 0 01-4.043 5.306M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                      />
                    </svg>
                  )}
                </button>
              </div>
              {errors.password && (
                <p className="text-red-500 text-sm mt-1">
                  {String(errors.password.message)}
                </p>
              )}
            </div>
            <button
              disabled={loginMutation.isPending}
              className="w-full mt-2 text-xl flex justify-center font-semibold font-Poppins cursor-pointer bg-blue-600 hover:bg-blue-700 text-white py-2 rounded-lg transition"
              type="submit"
            >
              {loginMutation.isPending ? (
                <div className="h-6 w-6 border-2 border-gray-100 border-t-transparent rounded-full animate-spin" />
              ) : (
                <>Login</>
              )}
            </button>
          </form>
        )}

        {step === "code" && codeForm}
        {step === "enrol" && enrolForm}
        {step === "codes" && codesPanel}

        {serverError && (
          <p className="text-red-500 text-sm mt-2 text-center">{serverError}</p>
        )}
      </div>
      <Modal
        isOpen={showRestrictedModal}
        onClose={() => setShowRestrictedModal(false)}
        title="Account Restricted"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-gray-700">
            Your account is currently restricted. Please contact support or the
            site administration for assistance.
          </p>
          <div className="flex justify-end gap-2">
            <button
              className="px-4 py-2 bg-blue-600 text-white rounded"
              onClick={() => setShowRestrictedModal(false)}
            >
              Close
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Page;
