"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/user-ui/src/utils/axiosInstance";
import { countries } from "apps/user-ui/src/utils/countries";
import { Plus, X, MapPin, Edit, Trash2 } from "lucide-react";
import Link from "next/link";
import React, { useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { LAYER } from "@packages/utils/layers";

// Row 1475. What a buyer reads when one of the address writes fails without an
// answer to repeat. Three cases, because the screen can tell them apart and used to
// report all of them as the first:
//
//   - no answer at all: the request never reached the server, or the answer was lost on
//     the way back, so the reload advice is honest and stays;
//   - the server answered and refused with nothing to repeat - a 500 with an empty
//     body, a 502, a 400 with an empty body. It was reached, so the screen must not say
//     it was not, and reloading is still worth a try;
//   - the session ended (401). That is the one thing a 401 does tell the screen, and it
//     is the case where reloading cannot help: the page comes back the same and the
//     next press fails the same way. So the card says the session ended and offers the
//     way back in, which is the only thing it can honestly do about it.
const EDIT_NOT_SAVED =
  "We could not reach the server. The address may not have been changed, so reload the page before trying again.";
const DELETE_MAYBE_DELETED =
  "We could not reach the server. The address may already be deleted, so reload the page before trying again.";
const DEFAULT_MAYBE_UNCHANGED =
  "We could not reach the server. The default address may not have changed, so reload the page before trying again.";
const EDIT_REFUSED =
  "The server refused the change, so the address may not have been changed. Try again.";
const DELETE_REFUSED =
  "The server refused the delete, so the address may already be deleted. Try again.";
const DEFAULT_REFUSED =
  "The server refused the change, so the default address may not have changed. Try again.";
const SESSION_ENDED =
  "Your session has ended, so the request was refused. Sign in again and then retry.";

/** What a failed write prints, and whether the buyer needs a way back in. */
type RefusalSurface = { text: string; signIn?: boolean };

interface ShippingAddressSectionProps {
  onSelectAddress?: (id: string) => void;
  selectedAddressId?: string;
  onAddressDeleted?: (id: string) => void;
}

const ShippingAddressSection: React.FC<ShippingAddressSectionProps> = ({
  onSelectAddress,
  selectedAddressId,
  onAddressDeleted,
}) => {
  const [showModal, setShowModal] = useState(false);
  const [editAddress, setEditAddress] = useState<any>(null);
  const queryClient = useQueryClient();
  
  const user = queryClient.getQueryData(["user"]) as any;

  const { data: addresses = [], isLoading } = useQuery({
    queryKey: ["shipping-addresses"],
    queryFn: async () => {
      const res = await axiosInstance.get("/api/shipping-addresses");
      return res.data.addresses;
    },
  });

  const {
    register,
    handleSubmit,
    reset,
    setValue,
    formState: { errors },
  } = useForm({
    defaultValues: {
      label: "Home",
      name: "",
      phone: "",
      street: "",
      city: "",
      state: "",
      zip: "",
      country: "Egypt",
      isDefault: false,
    },
  });

  const { mutate: addAddress } = useMutation({
    mutationFn: async (payload: any) => {
      const res = await axiosInstance.post("/api/add-address", payload);
      return res.data.address;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["shipping-addresses"] });
      reset();
      setShowModal(false);
    },
  });

  // Row 1475. Edit, delete and set-default had no error path at all, so a refusal
  // from the server was a click that did nothing: the modal stayed as it was and the
  // card said nothing. Add's surface arrives with the 1115 cut, so it is not touched
  // here; this is written to sit beside it, one surface per write.
  //
  // The sentence shown is the server's own when it carries one - "Address not found
  // or unauthorized", "Nothing to update.", the input refusals - and ours when there
  // is nothing to repeat. A 429 is left to the interceptor's toast, which already says
  // the request was not sent: a second sentence saying the same thing on a card that
  // has nothing else to say is noise.
  const refusalSentence = (
    error: any,
    fallback: { refused: string; unreachable: string }
  ): RefusalSurface | null => {
    if (error?.response?.status === 429) return null;
    const status = error?.response?.status;
    const message = (error?.response?.data as { message?: unknown } | undefined)?.message;
    // A 401 is the one answer that says what happened to the session, so it is its own
    // case and it keeps the way back in even when the body carries a sentence: the
    // server's own words plus a sign-in link is more use than either alone.
    if (status === 401) return { text: SESSION_ENDED, signIn: true };
    if (typeof message === "string" && message.trim()) return { text: message.trim() };
    // Nothing to repeat, so the screen says only what it knows: an error carrying a
    // response is a server that answered and refused, and one without is a request
    // that never got an answer.
    return { text: error?.response ? fallback.refused : fallback.unreachable };
  };
  // The modal, for an edit that was refused; and one message per card, keyed by the
  // card's id. One slot for all of them was a last-writer-wins race: the client retries
  // a 5xx, so a slow retry of a delete on one card landed after a delete on another and
  // took the slot, leaving the card whose refusal carried a real sentence with nothing
  // printed and the other one showing a hedge for an action two seconds old. A success
  // cleared the slot the same way, so it could erase a different card's message.
  const [editError, setEditError] = useState<RefusalSurface | null>(null);
  const [cardErrors, setCardErrors] = useState<Record<string, RefusalSurface>>({});
  // Which request is the latest one per card *and per action*. A response may only write
  // a card's slot if it belongs to that card's most recent request of the same action.
  //
  // Per action, not per card, because a card carries two independent actions and each
  // answer is only about its own. With one counter per card, pressing set-default after
  // a delete bumped the delete's request out of date, so the delete's refusal was
  // dropped on arrival and the buyer saw the card sit still. The card's slot stays one
  // slot - a card shows one message at a time - and the newest answer of any action
  // still owns it; what the counter protects is the order within an action.
  type CardAction = "delete" | "default";
  const latestRequestByCard = useRef<Record<string, number>>({});
  const requestKey = (id: string, action: CardAction) => `${id}:${action}`;
  const nextRequestSeq = (id: string, action: CardAction) => {
    const key = requestKey(id, action);
    const next = (latestRequestByCard.current[key] ?? 0) + 1;
    latestRequestByCard.current[key] = next;
    return next;
  };
  const isLatestRequest = (id: string, action: CardAction, seq: number) =>
    latestRequestByCard.current[requestKey(id, action)] === seq;
  // Which action wrote the message a card is currently showing, so a success clears
  // only a message of its own action: a set-default succeeding does not retract a
  // delete the server refused.
  const messageActionByCard = useRef<Record<string, CardAction>>({});
  const setCardMessage = (
    id: string,
    message: RefusalSurface | null,
    action?: CardAction
  ) =>
    setCardErrors((current) => {
      const next = { ...current };
      if (message) {
        next[id] = message;
        if (action) messageActionByCard.current[id] = action;
      } else {
        delete next[id];
        delete messageActionByCard.current[id];
      }
      return next;
    });

  const { mutate: editAddressMutate } = useMutation({
    mutationFn: async ({ addressId, ...payload }: any) => {
      const res = await axiosInstance.put(`/api/edit-address/${addressId}`, payload);
      return res.data.address;
    },
    onError: (error: any) => {
      setEditError(refusalSentence(error, { refused: EDIT_REFUSED, unreachable: EDIT_NOT_SAVED }));
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["shipping-addresses"] });
      reset();
      setShowModal(false);
      setEditAddress(null);
      setEditError(null);
    },
  });

  const { mutate: deleteAddress } = useMutation({
    mutationFn: async ({ id }: { id: string; seq: number }) => {
      await axiosInstance.delete(`/api/delete-address/${id}`);
    },
    onError: (error: any, { id, seq }) => {
      if (!isLatestRequest(id, "delete", seq)) return;
      setCardMessage(
        id,
        refusalSentence(error, { refused: DELETE_REFUSED, unreachable: DELETE_MAYBE_DELETED }),
        "delete"
      );
    },
    onSuccess: (_data, { id, seq }) => {
      queryClient.invalidateQueries({ queryKey: ["shipping-addresses"] });
      // Only this card's slot, only if this is still the latest delete on it, and only
      // if the message it holds was the delete's: a success on one card must not clear
      // another card's message, and a set-default must not retract a refused delete.
      if (isLatestRequest(id, "delete", seq) && messageActionByCard.current[id] === "delete")
        setCardMessage(id, null);
      // The caller may be holding this id as the delivery address for a
      // checkout; leaving it selected sent a dead id to the server.
      onAddressDeleted?.(id);
    },
  });

  const { mutate: setDefaultAddress } = useMutation({
    mutationFn: async ({ id }: { id: string; seq: number }) => {
      const res = await axiosInstance.put(`/api/set-default-address/${id}`);
      return res.data;
    },
    onError: (error: any, { id, seq }) => {
      if (!isLatestRequest(id, "default", seq)) return;
      setCardMessage(
        id,
        refusalSentence(error, { refused: DEFAULT_REFUSED, unreachable: DEFAULT_MAYBE_UNCHANGED }),
        "default"
      );
    },
    onSuccess: (_data, { id, seq }) => {
      queryClient.invalidateQueries({ queryKey: ["shipping-addresses"] });
      if (isLatestRequest(id, "default", seq) && messageActionByCard.current[id] === "default")
        setCardMessage(id, null);
    },
  });

  const onSubmit = async (data: any) => {
    if (editAddress) {
      setEditError(null);
      editAddressMutate({ addressId: editAddress.id, ...data });
    } else {
      addAddress({
        ...data,
        isDefault: data?.isDefault === "true" || data?.isDefault === true,
      });
    }
  };


  const handleEdit = (address: any) => {
    setEditError(null);
    setEditAddress(address);
    setShowModal(true);
    Object.entries(address).forEach(([key, value]) => {
      setValue(key as any, value);
    });
  };


  const handleAdd = () => {
    setEditError(null);
    setEditAddress(null);
    reset();
    if (user?.phone) {
      setValue("phone", user.phone);
    }
    setShowModal(true);
  };

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center">
        <div>
          <p className="text-sm text-gray-500 mt-1">Manage your delivery addresses</p>
        </div>
        <button
          onClick={handleAdd}
          className="flex items-center gap-2 text-white bg-blue-600 px-4 py-2 rounded-lg hover:bg-blue-700 transition-colors duration-200 disabled:opacity-50"
          disabled={addresses.length >= 3}
        >
          <Plus className="w-4 h-4" /> Add New Address
        </button>
      </div>

      <div className="space-y-4">
        {isLoading ? (
          <div>Loading...</div>
        ) : addresses.length === 0 ? (
          <div className="text-gray-500">No addresses found.</div>
        ) : (
          [...addresses].sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0)).map((address: any) => (
            <div
              key={address.id}
              // The card is what a buyer means to pick. It had no click handler
              // at all, so the picker could never pick anything and a buyer with
              // two non-default addresses was stuck.
              role={onSelectAddress ? "button" : undefined}
              tabIndex={onSelectAddress ? 0 : undefined}
              onClick={onSelectAddress ? () => onSelectAddress(address.id) : undefined}
              onKeyDown={
                onSelectAddress
                  ? (event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onSelectAddress(address.id);
                      }
                    }
                  : undefined
              }
              aria-pressed={onSelectAddress ? selectedAddressId === address.id : undefined}
              className={`border rounded-lg p-4 transition-all duration-200 ${
                selectedAddressId === address.id
                  ? "border-blue-500 ring-2 ring-blue-200 bg-blue-50"
                  : address.isDefault
                    ? "border-blue-200 bg-blue-50"
                    : "border-gray-200 hover:border-gray-300"
                } ${onSelectAddress ? "cursor-pointer" : ""}`}
            >
              <div className="flex justify-between items-start">
                <div className="flex items-start gap-3">
                  <div className="flex items-center gap-2">
                    <MapPin className="w-5 h-5 text-gray-400" />
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800">
                      {address.label}
                    </span>
                    {address.isDefault && (
                      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-800">
                        Default
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={(event) => {
                      event.stopPropagation();
                      setDefaultAddress({ id: address.id, seq: nextRequestSeq(address.id, "default") });
                    }}
                    className="text-sm text-blue-600 hover:text-blue-800 transition-colors"
                    disabled={address.isDefault}
                  >
                    {address.isDefault ? "Default" : "Set as Default"}
                  </button>
                  <button
                    className="text-gray-400 hover:text-gray-600 transition-colors"
                    onClick={(event) => {
                      event.stopPropagation();
                      handleEdit(address);
                    }}
                  >
                    <Edit className="w-4 h-4" />
                  </button>
                  <button
                    onClick={(event) => {
                      event.stopPropagation();
                      deleteAddress({ id: address.id, seq: nextRequestSeq(address.id, "delete") });
                    }}
                    className="text-gray-400 hover:text-red-600 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Row 1475: a delete or set-default the server refused says so on the
                  card it was pressed on, not in a toast that is gone before it is read. */}
              {cardErrors[address.id] && (
                <p
                  role="alert"
                  className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
                >
                  {cardErrors[address.id].text}{" "}
                  {cardErrors[address.id].signIn && (
                    <Link href="/login" className="font-medium underline">
                      Sign in
                    </Link>
                  )}
                </p>
              )}

              <div className="mt-3">
                <p className="font-medium text-gray-900">{address.name}</p>
                {address.phone && (
                  <p className="text-sm text-gray-600 mt-1">
                    {address.phone}
                  </p>
                )}
                <p className="text-sm text-gray-600 mt-1">
                  {address.street}
                </p>
                <p className="text-sm text-gray-600">
                  {address.city}, {address.state} {address.zip}
                </p>
                <p className="text-sm text-gray-600">{address.country}</p>
              </div>
            </div>
          ))
        )}
      </div>

      {showModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex justify-center items-center p-4" style={{ zIndex: LAYER.modal }}>
          <div className="bg-white w-full max-w-lg rounded-xl shadow-2xl relative max-h-[90vh] overflow-y-auto">
            <button
              onClick={() => { setShowModal(false); setEditAddress(null); setEditError(null); }}
              className="absolute top-4 right-4 text-gray-400 hover:text-gray-600 transition-colors"
            >
              <X className="h-6 w-6" />
            </button>

            <div className="p-6 border-b border-gray-200">
              <h3 className="text-xl font-semibold text-gray-800">
                {editAddress ? "Edit Address" : "Add New Address"}
              </h3>
              <p className="text-sm text-gray-500 mt-1">
                {editAddress ? "Edit your shipping address" : "Add a new shipping address for your orders"}
              </p>
            </div>

            <form onSubmit={handleSubmit(onSubmit)} className="p-6 space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Address Label
                </label>
                <select
                  {...register("label")}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                >
                  <option value="Home">Home</option>
                  <option value="Work">Work</option>
                  <option value="Other">Other</option>
                </select>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Full Name *
                </label>
                <input
                  placeholder="Enter your full name"
                  {...register("name", { required: "Name is required" })}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                />
                {errors.name && (
                  <p className="text-red-500 text-xs mt-1">
                    {errors.name.message}
                  </p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Phone Number
                </label>
                <input
                  type="tel"
                  placeholder="+1 (555) 123-4567"
                  {...register("phone", {
                    pattern: {
                      value: /^(\+?[1-9]\d{6,14}|0?1[0125]\d{8})$/,
                      message: "Invalid phone number format",
                    },
                  })}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                />
                {errors.phone && (
                  <p className="text-red-500 text-xs mt-1">
                    {errors.phone.message}
                  </p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Street Address *
                </label>
                <input
                  placeholder="Enter street address"
                  {...register("street", { required: "Street address is required" })}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                />
                {errors.street && (
                  <p className="text-red-500 text-xs mt-1">
                    {errors.street.message}
                  </p>
                )}
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    City *
                  </label>
                  <input
                    placeholder="Enter city"
                    {...register("city", { required: "City is required" })}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                  />
                  {errors.city && (
                    <p className="text-red-500 text-xs mt-1">
                      {errors.city.message}
                    </p>
                  )}
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    State/Province *
                  </label>
                  <input
                    placeholder="Enter state"
                    {...register("state", { required: "State is required" })}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                  />
                  {errors.state && (
                    <p className="text-red-500 text-xs mt-1">
                      {errors.state.message}
                    </p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    ZIP Code *
                  </label>
                  <input
                    placeholder="Enter ZIP code"
                    {...register("zip", { required: "ZIP code is required" })}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                  />
                  {errors.zip && (
                    <p className="text-red-500 text-xs mt-1">
                      {errors.zip.message}
                    </p>
                  )}
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    Country *
                  </label>
                  <select
                    {...register("country", { required: "Country is required" })}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                  >
                  {countries.map((country)=>(
                    <option key={country} value={country}>{country}</option>
                  ))}
                  </select>
                  {errors.country && (
                    <p className="text-red-500 text-xs mt-1">
                      {errors.country.message}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="isDefault"
                  {...register("isDefault")}
                  className="w-4 h-4 text-blue-600 bg-gray-300 rounded focus:ring-blue-500"
                />
                <label htmlFor="isDefault" className="text-sm text-gray-700">
                  Set as default address
                </label>
              </div>
              {/* Row 1475: an edit the server refused leaves the modal open with the
                  buyer's changes still in it, and says why above the button they pressed. */}
              {editError && (
                <p
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
                >
                  {editError.text}{" "}
                  {editError.signIn && (
                    <Link href="/login" className="font-medium underline">
                      Sign in
                    </Link>
                  )}
                </p>
              )}
              <div className="flex gap-3 pt-4">
                <button
                  type="button"
                  onClick={() => { setShowModal(false); setEditAddress(null); setEditError(null); }}
                  className="flex-1 border border-gray-300 text-gray-700 py-2 px-4 rounded-lg hover:bg-gray-50 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="flex-1 text-white bg-blue-600 py-2 px-4 rounded-lg hover:bg-blue-700 transition-colors"
                >
                  {editAddress ? "Save Changes" : "Save Address"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default ShippingAddressSection;