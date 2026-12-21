import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import type { ButtonHTMLAttributes, Ref } from "react";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[10px] text-[15px] font-semibold transition-colors disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "yy-primary bg-[var(--coral)] text-[#2A1712] hover:bg-[var(--coral-d)]",
        outline: "border border-[var(--line-strong)] bg-[var(--card)] text-[var(--ink)] hover:bg-[var(--hover)]",
        ghost: "bg-transparent text-[var(--ink)] hover:bg-[var(--hover)]",
      },
      size: {
        default: "min-h-11 px-4 py-2",
        icon: "size-11",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  /** React 19 passes `ref` as a prop; it reaches the button through the spread below. */
  ref?: Ref<HTMLButtonElement>;
}

export function Button({ className, variant, size, asChild = false, type = "button", ...props }: ButtonProps) {
  const Comp = asChild ? Slot : "button";
  return <Comp className={cn(buttonVariants({ variant, size }), className)} type={asChild ? undefined : type} {...props} />;
}

export { buttonVariants };
