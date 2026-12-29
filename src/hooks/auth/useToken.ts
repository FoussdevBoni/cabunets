import { useDispatch, useSelector } from "react-redux"
import { setUser } from "../../reducer/userSlice"
import type { store } from "../../reducer/store"

export default function useToken() {
  const dispatch = useDispatch()
  const userData = useSelector((state: ReturnType<typeof store.getState>) => state.user.userData as { token?: string } | null)

  const saveToken = (token: string) => {
    dispatch(setUser({ ...(userData || {}), token }))
  }

  const deleteToken = ()=>{
        dispatch(setUser(null))
  }
  return { token: userData?.token ?? "", saveToken , deleteToken }
}
