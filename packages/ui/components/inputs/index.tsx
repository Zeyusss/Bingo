import {forwardRef} from "react";
import React from "react"


interface BaseProps {
    label?:string;
    type?:"text"|"number"|"password"|"email"|"textarea";
    className?:string;
}

type InputProps = BaseProps & React.InputHTMLAttributes<HTMLInputElement>;

type TextareaProps = BaseProps & React.TextareaHTMLAttributes<HTMLTextAreaElement>;

type Props = InputProps | TextareaProps;

const Input = forwardRef<HTMLInputElement | HTMLTextAreaElement,Props> (
({
        label,type="text",className, ...props} ,ref) => {
        const id = React.useId();
        return (
        <div className="w-full">
            {label && (
                <label htmlFor={id} className="block font-semibold text-gray-600 mb-1">
                {label}
                </label>
            )}
            {type === "textarea" ? (
                <textarea id={id} ref={ref as React.Ref<HTMLTextAreaElement>} className={`w-full border outline-none border-gray-700 bg-transparent p-2 rounded-md text-black ${className}`} 
                {...(props as TextareaProps)}
                />
            ):(
                <input id={id} type={type} ref={ref as React.Ref<HTMLInputElement>}
                className={`w-full border outline-none border-gray-700 bg-transparent p-2 rounded-md text-black ${className}`}
                {...(props as InputProps)}
                />
            )}
            </div>
            )
        
    }
);

Input.displayName = "Input";

export default Input;
