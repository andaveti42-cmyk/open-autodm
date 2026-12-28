"use client";

import { usePathname } from "next/navigation";
import Link from "next/link";
import { useState } from "react";
import { Menu } from "lucide-react";
import { ThemeToggle } from "@/components/ui/ThemeToggle";

const TITLES: Record<string, string> = {
    "/dashboard": "Dashboard",
    "/inbox": "Inbox",
    "/automations": "Automations",
    "/flows": "Flow Builder",
    "/analytics": "Analytics",
    "/settings": "Settings",
    "/setup": "Setup Wizard",
};

export function Topbar() {
    const [open,setOpen] = useState(false);
    const pathname = usePathname();
    const title = Object.entries(TITLES).find(([path]) => pathname.startsWith(path))?.[1] ?? "open-autoDM";

    return (
        <header className="sticky top-0 z-40 flex h-14 w-full items-center justify-between bg-background/85 backdrop-blur-md border-b border-border px-4 lg:px-8">
            <div className="flex items-center gap-3">
                <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)} className="lg:hidden p-1.5 -ml-1.5 rounded-md text-muted-foreground hover:bg-muted hover:text-foreground transition-colors">
                    <Menu className="w-4 h-4" />
                    <span className="sr-only">Toggle menu</span>
                </button>
                {open && <nav aria-label="Mobile navigation" className="absolute left-3 top-12 z-50 grid w-56 rounded-xl border border-border bg-card p-2 shadow-lg lg:hidden">
                    {Object.entries(TITLES).map(([href,label])=><Link key={href} href={href} onClick={()=>setOpen(false)}
                      className="rounded-lg p-3 text-sm hover:bg-muted">{label}</Link>)}
                </nav>}
                <h1 className="text-[15px] font-heading font-semibold tracking-tight text-foreground">{title}</h1>
            </div>

            <ThemeToggle />
        </header>
    );
}
