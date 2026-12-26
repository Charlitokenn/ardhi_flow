import {createContext, type ReactNode, useCallback, useContext} from 'react'
import {toast} from 'sonner'

interface ToastOptions {
    title: string
    description?: string
    duration?: number
    variant?: "default" | "success" | "error" | "warning"
    showAction?: boolean
    actionLabel?: string
    onAction?: () => void
}

interface ToastContextType {
    showToast: (options: ToastOptions) => void
}

const ToastContext = createContext<ToastContextType | undefined>(undefined)

export function ToastContextProvider({children}: { children: ReactNode }) {
    // Shown by the single sonner <Toaster /> mounted in main.tsx.
    const showToast = useCallback((options: ToastOptions) => {
        const {title, description, duration, variant = "default", showAction, actionLabel, onAction} = options
        const notify = variant === "default" ? toast : toast[variant]

        notify(title, {
            description,
            duration,
            action: showAction && actionLabel
                ? {label: actionLabel, onClick: () => onAction?.()}
                : undefined,
        })
    }, [])

    return (
        <ToastContext.Provider value={{showToast}}>
            {children}
        </ToastContext.Provider>
    )
}

export function useToast() {
    const context = useContext(ToastContext)
    if (!context) {
        throw new Error('useToast must be used within ToastContextProvider')
    }
    return context
}