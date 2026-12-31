import { useState } from "react";
import { UserRound } from "lucide-react";
import { initials } from "@/lib/account-avatar";
import { cn } from "@/lib/utils";

export function AccountAvatar({ name, photo, large = false }: {
	name?: string;
	photo?: string | null;
	large?: boolean;
}) {
	const [failed, setFailed] = useState<string>();
	const showPhoto = photo && photo !== failed && /^data:image\/(jpeg|png|webp);base64,/.test(photo);
	return (
		<span
			aria-hidden="true"
			className={cn(
				"inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full font-medium tracking-tight ring-1 ring-fg/10",
				large ? "size-16 text-xl" : "size-8 text-[13px]",
				showPhoto ? "bg-surface-2" : name ? "bg-accent/10 text-accent" : "bg-fg/5 text-fg/70",
			)}
		>
			{showPhoto ? <img className="size-full object-cover" src={photo} alt="" draggable={false} onError={() => setFailed(photo)} />
				: name ? initials(name) : <UserRound size={18} strokeWidth={1.7} />}
		</span>
	);
}
